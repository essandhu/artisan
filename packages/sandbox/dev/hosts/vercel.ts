import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { APIError, Sandbox, Snapshot, type NetworkPolicy } from "@vercel/sandbox";

import { runApart } from "./apart.ts";
import { CPUS, MEMORY_GB, type TrialHost, type TrialNetwork, type TrialSandbox } from "./host.ts";
import { required } from "./required.ts";

export const VERCEL_VARIABLES = [
  ...["VERCEL_TOKEN", "VERCEL_TEAM_ID", "VERCEL_TEAM_SLUG"],
  ...["VERCEL_PROJECT_ID", "VERCEL_PROJECT_NAME"],
];

const IMAGE = "artisan-agent:trial";
const PREFIX = "artisan-trial-";
const HOUR = 3600;
/** The shortest that Vercel allows. */
const ONE_DAY_MS = 24 * HOUR * 1000;

/** Never leaves anything open that is not listed. */
export function vercelPolicy(network: TrialNetwork): NetworkPolicy {
  if (network === "open") return "allow-all";
  const { allow, inject, forward } = network;
  return {
    allow: {
      ...Object.fromEntries(allow.map((host) => [host, []])),
      ...(inject && {
        [inject.host]: [{ transform: [{ headers: { [inject.header]: inject.value } }] }],
      }),
      ...(forward && { [forward.host]: [{ forwardURL: forward.to }] }),
    },
  };
}

export function openHost(): TrialHost {
  const account = {
    token: required("VERCEL_TOKEN"),
    teamId: required("VERCEL_TEAM_ID"),
    projectId: required("VERCEL_PROJECT_ID"),
  };
  // Otherwise a call to a sandbox that has ended would start it again.
  const find = (name: string) => Sandbox.get({ ...account, name, resume: false });

  return {
    name: "Vercel Sandbox",
    // In Washington, D.C., the default. Memory is counted for at least a minute.
    price: ({ seconds, cpuSeconds }) =>
      (cpuSeconds / HOUR) * 0.128 + (Math.max(60, seconds) / HOUR) * MEMORY_GB * 0.0212,
    snapshotKinds: ["files"],
    canForward: true,

    async prepare(say) {
      const registry = "vcr.vercel.com";
      const team = required("VERCEL_TEAM_SLUG");
      const image = `${registry}/${team}/${required("VERCEL_PROJECT_NAME")}/${IMAGE}`;
      // So that the token is not kept in Docker's own settings.
      const settings = await mkdtemp(join(tmpdir(), "artisan-trial-docker-"));
      const docker = ["--config", settings];
      try {
        const login = ["login", registry, "--username", account.teamId, "--password-stdin"];
        await runApart("docker", [...docker, ...login], account.token);
        await runApart("docker", ["tag", "artisan-agent", image]);
        say("Sending the agent's image to Vercel. This takes a few minutes.");
        await runApart("docker", [...docker, "push", "--quiet", image]);
      } finally {
        await rm(settings, { recursive: true, force: true });
      }
      // Vercel still works on it after the push, and says so only when a sandbox is asked for.
      for (let minute = 0; ; minute += 0.5) {
        try {
          const sandbox = await this.create({
            from: "agent",
            network: { allow: [] },
            seconds: 60,
          });
          await sandbox.destroy();
          return;
        } catch (error) {
          if (!textOf(error).includes("image_not_ready") || minute >= 15) throw readable(error);
          await new Promise((resolve) => setTimeout(resolve, 30_000));
        }
      }
    },

    async create({ from, network, seconds }) {
      const options = {
        ...account,
        name: `${PREFIX}${randomBytes(8).toString("hex")}`,
        resources: { vcpus: CPUS },
        timeout: seconds * 1000,
        persistent: false,
        networkPolicy: vercelPolicy(network),
      };
      try {
        if (typeof from === "object") {
          const source = { type: "snapshot" as const, snapshotId: from.snapshot };
          return asTrialSandbox(await Sandbox.create({ ...options, source }), find);
        }
        // For Docker, the image that Vercel starts by default.
        return asTrialSandbox(
          await Sandbox.create({ ...options, ...(from === "agent" && { image: IMAGE }) }),
          find,
        );
      } catch (error) {
        throw readable(error);
      }
    },

    async isRunning(id) {
      try {
        const { status } = (await find(id)).currentSession();
        return status === "running" || status === "pending";
      } catch (error) {
        if (isGone(error)) return false;
        throw readable(error);
      }
    },

    async start(id, script, onOutput) {
      const command = await (
        await find(id)
      ).runCommand({ cmd: "sh", args: ["-c", script], detached: true });
      void (async () => {
        for await (const { data } of command.logs()) onOutput(data);
      })().catch(() => undefined);
      return command.cmdId;
    },

    async follow(id, commandId, onOutput) {
      const command = await (await find(id)).getCommand(commandId);
      for await (const { data } of command.logs()) onOutput(data);
      return (await command.wait()).exitCode;
    },

    async deleteSnapshot(snapshotId) {
      try {
        await (await Snapshot.get({ ...account, snapshotId })).delete();
      } catch (error) {
        if (!isGone(error)) throw readable(error);
      }
    },

    async cleanUp() {
      let count = 0;
      for await (const { name } of await Sandbox.list(account)) {
        if (!name.startsWith(PREFIX)) continue;
        try {
          await (await find(name)).delete();
          count += 1;
        } catch (error) {
          if (!isGone(error)) throw readable(error);
        }
      }
      return count;
    },
  };
}

function asTrialSandbox(sandbox: Sandbox, find: (name: string) => Promise<Sandbox>): TrialSandbox {
  /** An image without a user of its own runs everything as root, and may not have `sudo`. */
  let isRoot: Promise<boolean> | undefined;
  const execute = async (script: string, sudo: boolean) => {
    const finished = await sandbox.runCommand({ cmd: "sh", args: ["-c", script], sudo });
    return {
      code: finished.exitCode,
      stdout: await finished.stdout(),
      stderr: await finished.stderr(),
    };
  };
  return {
    id: sandbox.name,
    async run(script, { root = false } = {}) {
      if (!root) return execute(script, false);
      isRoot ??= execute("id -u", false).then(({ stdout }) => stdout.trim() === "0");
      return execute(script, !(await isRoot));
    },
    write: (path, content) => sandbox.writeFiles([{ path, content }]),
    snapshot: async () => (await sandbox.snapshot({ expiration: ONE_DAY_MS })).snapshotId,
    async destroy() {
      let cpuMs: number | undefined;
      try {
        cpuMs = (await sandbox.stop()).activeCpuDurationMs;
      } catch {
        // It has ended already, by itself or for a snapshot. Deleting it is what counts.
        cpuMs = await find(sandbox.name).then(
          (ended) => ended.totalActiveCpuDurationMs,
          () => undefined,
        );
      }
      try {
        await sandbox.delete();
      } catch (error) {
        if (!isGone(error)) throw readable(error);
      }
      return cpuMs === undefined ? {} : { cpuSeconds: cpuMs / 1000 };
    },
  };
}

const isGone = (error: unknown) =>
  error instanceof APIError && [404, 410].includes(error.response.status);

/** The library puts the reason next to its message and not in it. */
const textOf = (error: unknown): string =>
  error instanceof APIError
    ? `${error.message} ${error.text ?? JSON.stringify(error.json ?? "")}`
    : String(error);
const readable = (error: unknown) => new Error(textOf(error), { cause: error });
