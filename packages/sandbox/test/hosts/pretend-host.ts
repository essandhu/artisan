import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, copyFile, mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import {
  SnapshotRefused,
  type Finished,
  type TrialHost,
  type TrialNetwork,
  type TrialSandbox,
} from "../../dev/hosts/host.ts";
import { docker, TEST_IMAGE_WITH_GIT } from "../docker.ts";

/** What can be wrong with a host. The trial has to notice each of them. */
export type Flaw =
  | "key in a file"
  | "key in shared memory"
  | "key in a process"
  | "no key added"
  | "one host open"
  | "open by address"
  | "no snapshot of files only"
  | "snapshot without a file"
  | "command ends early"
  | "output only from now on"
  | "cannot be picked up"
  | "no output after the end"
  | "gone after the end"
  | "another exit code"
  | "refusals get lost"
  | "answers get lost"
  | "never ends";

export interface Settings {
  folder: string;
  flaw?: Flaw | undefined;
  standInPort: number;
}
export const STAND_IN = "https://stand-in.test";

/** The address of this file with the settings in it, for the processes that the trial starts. */
export const moduleFor = (settings: Settings): string => {
  const address = new URL(import.meta.url);
  address.searchParams.set("settings", JSON.stringify(settings));
  return address.href;
};
export const openHost = (): TrialHost =>
  hostWith(JSON.parse(new URL(import.meta.url).searchParams.get("settings") ?? "") as Settings);

/** A host made of containers on this machine. It needs no account, and they have no network. */
export function hostWith(settings: Settings): TrialHost {
  const { folder, flaw } = settings;
  const label = `artisan.trial-test=${folder}`;
  return {
    name: "Pretend",
    price: ({ seconds }) => seconds,
    snapshotKinds: ["files", ...(flaw === "no snapshot of files only" ? ["all"] : [])],
    canForward: true,
    prepare: () => Promise.resolve(),

    async create({ from, network, seconds }) {
      const id = `artisan-trial-test-${randomUUID()}`;
      const outside = join(folder, id);
      await mkdir(outside, { recursive: true });
      await chmod(outside, 0o777);
      const inside = fileURLToPath(new URL("inside.mjs", import.meta.url));
      await copyFile(inside, join(outside, "inside.mjs"));
      const curl = '#!/bin/sh\nexec node /outside/inside.mjs curl "$@"\n';
      await writeFile(join(outside, "curl"), curl, { mode: 0o755 });
      await writeFile(join(outside, "docker"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      await docker(
        // Root has all its powers on a real host, where each sandbox is a machine of its own.
        ...[
          "run",
          "--cap-add",
          "SYS_PTRACE",
          "--detach",
          "--init",
          "--name",
          id,
          "--label",
          label,
          "--network",
          "none",
        ],
        ...[
          "--volume",
          `${outside}:/outside`,
          "--env",
          "PATH=/outside:/usr/local/bin:/usr/bin:/bin",
        ],
        ...["--env", "NODE_OPTIONS=--import=/outside/inside.mjs"],
        typeof from === "object" ? from.snapshot : TEST_IMAGE_WITH_GIT,
        ...["sleep", flaw === "never ends" ? "3600" : String(seconds)],
      );
      const key = network === "open" ? undefined : network.inject?.value;
      if (key && flaw === "key in a file") await execute(id, `echo ${key} > /var/tmp/k`);
      if (key && flaw === "key in shared memory") await execute(id, `echo ${key} > /dev/shm/k`);
      if (key && flaw === "key in a process") {
        await docker("exec", "--detach", "--env", `K=${key}`, id, "sleep", "600");
      }
      return new PretendSandbox(id, outside, network, settings);
    },

    isRunning: async (id) =>
      (await docker("inspect", "--format", "{{.State.Running}}", id)) === "true",

    async start(id, script, onOutput) {
      const command = `/var/tmp/${randomUUID()}`;
      const shell = flaw === "command ends early" ? "timeout 3 sh" : "sh";
      const kept = `${shell} -c "$SCRIPT" > ${command}.out 2>&1; echo $? > ${command}.code`;
      const user = ["--user", "node", "--env", `SCRIPT=${script}`];
      await docker("exec", "--detach", ...user, id, "sh", "-c", kept);
      void followFiles(id, command, 0, onOutput).catch(() => undefined);
      return command;
    },

    async follow(id, command, onOutput) {
      if (flaw === "cannot be picked up") throw new Error("No such command");
      const { stdout } = await execute(id, `wc -c < ${command}.out`);
      const hasEnded = (await execute(id, `cat ${command}.code`)).code === 0;
      if (hasEnded && flaw === "gone after the end") throw new Error("No such process");
      const isSilent =
        flaw === "output only from now on" || (hasEnded && flaw === "no output after the end");
      const from = isSilent ? Number(stdout) : 0;
      const code = await followFiles(id, command, from, onOutput);
      return flaw === "another exit code" ? 0 : code;
    },

    async deleteSnapshot(id) {
      await docker("image", "rm", id);
    },

    async cleanUp() {
      const all = await docker("ps", "--all", "--quiet", "--filter", `label=${label}`);
      const left = all.split("\n").filter(Boolean);
      if (left.length > 0) await docker("rm", "--force", ...left);
      return left.length;
    },
  };
}

class PretendSandbox implements TrialSandbox {
  readonly id: string;
  readonly #settings: Settings;
  #ended = false;

  constructor(id: string, outside: string, network: TrialNetwork, settings: Settings) {
    this.id = id;
    this.#settings = settings;
    void this.#answerRequests(outside, network);
  }

  run = (script: string, { root = false } = {}): Promise<Finished> =>
    execute(this.id, script, root ? "root" : "node");

  async write(path: string, content: Uint8Array): Promise<void> {
    const { code, stderr } = await execute(this.id, `cat > '${path}'`, "node", content);
    if (code !== 0) throw new Error(stderr);
  }

  async snapshot(kind: string): Promise<string> {
    if (this.#settings.flaw === "no snapshot of files only" && kind === "files") {
      throw new SnapshotRefused("400: snapshot_filesystem_only_disabled");
    }
    if (this.#settings.flaw === "snapshot without a file") {
      await execute(this.id, "rm /workspace/app/number.txt", "root");
    }
    return docker("commit", this.id);
  }

  async destroy() {
    this.#ended = true;
    await docker("rm", "--force", this.id);
    return { cpuSeconds: 1 };
  }

  /** The firewall. It works outside the container, as that of a real host does. */
  async #answerRequests(folder: string, network: TrialNetwork): Promise<void> {
    while (!this.#ended) {
      for (const name of await readdir(folder).catch(() => [])) {
        if (!name.endsWith(".request")) continue;
        const file = join(folder, name);
        const request = JSON.parse(await readFile(file, "utf8")) as Request;
        await rename(file, `${file}.seen`);
        const answer = await this.#pass(request, network);
        const to = file.replace(/request$/, "answer");
        await writeFile(`${to}.new`, JSON.stringify(answer));
        await rename(`${to}.new`, to);
      }
      await setTimeout(20);
    }
  }

  async #pass(request: Request, network: TrialNetwork): Promise<{ status: number; text: string }> {
    const { flaw, standInPort } = this.#settings;
    const { hostname, pathname } = new URL(request.url);
    const { allow, inject, forward } =
      network === "open" ? { allow: [hostname] } : { inject: undefined, ...network };
    if (flaw === "one host open" && hostname === "8.8.8.8") return { status: 302, text: "" };
    if (flaw === "open by address" && request.resolvedTo) return { status: 301, text: "" };
    const headers: Record<string, string> = { ...request.headers };
    if (hostname === inject?.host) {
      if (flaw !== "no key added") headers[inject.header] = inject.value;
    } else if (hostname === forward?.host) {
      headers["vercel-forwarded-host"] = hostname;
    } else {
      return allow.includes(hostname) ? { status: 200, text: "" } : { status: 0, text: "" };
    }
    const response = await fetch(`http://127.0.0.1:${String(standInPort)}${pathname}`, {
      ...{ method: request.method, headers, body: request.body ?? null },
    });
    // The stand-in gets every request, but the sandbox does not hear what it answered.
    const status = flaw === "refusals get lost" && !response.ok ? 200 : response.status;
    if (flaw === "answers get lost") return { status: 502, text: "Bad gateway" };
    return { status, text: await response.text() };
  }
}

interface Request {
  url: string;
  method: string;
  /** Where curl was told that the host is. */
  resolvedTo?: string;
  headers: Record<string, string>;
  body?: string;
}

async function execute(
  id: string,
  script: string,
  user = "root",
  input: Uint8Array = new Uint8Array(),
): Promise<Finished> {
  const child = spawn("docker", ["exec", "--interactive", "--user", user, id, "sh", "-c", script]);
  child.stdin.on("error", () => undefined);
  child.stdin.end(input);
  const ended = new Promise<number | null>((resolve) => {
    child.on("close", resolve);
  });
  const [stdout, stderr] = await Promise.all([text(child.stdout), text(child.stderr)]);
  return { code: await ended, stdout, stderr };
}

/** Reads what a command has written since `from`, until it has ended. */
async function followFiles(
  id: string,
  command: string,
  from: number,
  onOutput: (text: string) => void,
): Promise<number> {
  let at = from;
  for (;;) {
    // The code first, so that nothing written before it is missed.
    const code = await execute(id, `cat ${command}.code`);
    const output = await execute(id, `tail -c +${String(at + 1)} ${command}.out`);
    at += Buffer.byteLength(output.stdout);
    onOutput(output.stdout);
    if (code.code === 0) return Number(code.stdout);
    await setTimeout(100);
  }
}
