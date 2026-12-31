import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { createServer, type AddressInfo, type Server } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

import {
  SandboxError,
  type Command,
  type ExecRef,
  type FileInput,
  type OutputChunk,
  type PreviewUrl,
  type SandboxErrorCode,
  type SandboxProvider,
  type SandboxRef,
  type SandboxSpec,
  type SnapshotRef,
} from "@artisan/core";

import { runDocker, startDocker, type Finished } from "./docker-cli.ts";
import { requireFilePaths } from "./paths.ts";

// Keep these the same as in docker-helper.ts.
const STDOUT = 1;
const STDERR = 2;
const DONE = 3;
const ERROR = 4;
const USER = 1000;
const HOME = "/workspace";
const STATE = "/artisan";

const HEADER_BYTES = 5;
const MAX_PREVIEW_MS = 60 * 60_000;
/** On every sandbox, and on the snapshots made from one. */
const LABEL = "artisan.sandbox";
const EXPIRES_LABEL = "artisan.expires";
/**
 * Docker copies these from the developer's own settings into each new container, and a proxy's
 * address can hold a password. Setting them here replaces that.
 */
const PROXY_VARIABLES = ["HTTP_PROXY", "HTTPS_PROXY", "FTP_PROXY", "NO_PROXY", "ALL_PROXY"];

/** Keeps the system from ending a process when memory runs out. */
const SPARED = "-1000";

let helper: string | undefined;
/** The program that does each call's work inside the sandbox. */
const readHelper = () =>
  (helper ??= stripTypeScriptTypes(
    readFileSync(new URL("./docker-helper.ts", import.meta.url), "utf8"),
  ));

const hash = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, 32);
const lostError = (ref: SandboxRef) => new SandboxError("lost", `Sandbox ${ref.id} is gone`);
/** Not made any simpler, so that the sandbox itself looks up every part of it. */
const fromHome = (path: string) => (path.startsWith("/") ? path : `${HOME}/${path}`);

interface Frame {
  kind: number;
  content: Buffer;
}

interface Call {
  user: number;
  action: string[];
  request?: unknown;
  /** Sent after the request. */
  contents?: Uint8Array[];
}

interface Preview {
  sandboxId: string;
  server: Server;
  close: () => void;
}

/**
 * Runs each sandbox as a container on this machine. The image needs Node 18 or later, `sh` and
 * `sleep`. Commands run as user 1000, without root's powers, and there is no network at all until
 * the egress proxy exists. All state is in Docker, so a new provider finds the same sandboxes.
 */
export class DockerSandboxProvider implements SandboxProvider {
  /** When each sandbox's time is up, by its id. This never changes. */
  readonly #expiries = new Map<string, number>();
  readonly #previews = new Set<Preview>();
  /** Whether this Docker lets a container's own processes be spared when memory runs out. */
  #sparesProcesses: Promise<boolean | undefined> | undefined;

  async create(spec: SandboxSpec): Promise<SandboxRef> {
    if (spec.network.allowedHosts.length + spec.network.injectedCredentials.length > 0) {
      throw new Error("The Docker sandbox cannot allow hosts or add credentials yet");
    }
    void this.#removeExpired().catch(() => undefined);

    const name = `artisan-${hash(spec.idempotencyKey)}`;
    let started = await this.#start(name, spec);
    if (spec.source.kind === "image" && /no such image/i.test(started.stderr)) {
      const pulled = await runDocker("pull", "--quiet", spec.source.name);
      if (pulled.code !== 0) throw new SandboxError("unavailable", pulled.stderr);
      started = await this.#start(name, spec);
    }

    // Looks by name even after a failure, because an earlier call may have made it.
    const found = await runDocker(
      ...["container", "inspect", "--format", "{{.Id}} {{.State.Status}}", name],
    );
    if (found.code !== 0) {
      if (!isMissing(found)) throw new SandboxError("unavailable", found.stderr);
      if (started.code === 0) throw new SandboxError("lost", "The sandbox ended at once");
      throw new Error(`Docker could not create the sandbox: ${started.stderr}`);
    }
    const [id = "", status] = found.stdout.split(" ");
    const ref = { provider: "docker", id };
    if (status === "created") {
      // Either the start failed, or the call that made it has not got that far.
      const { code, stderr } = await runDocker("start", id);
      if (code !== 0) {
        await this.destroy(ref);
        throw new Error(`Docker could not start the sandbox: ${stderr}`);
      }
    }
    try {
      await this.#ask(ref, { user: 0, action: ["set-up"] });
    } catch (error) {
      // A retry may still finish what an unavailable Docker did not.
      if (!(error instanceof SandboxError)) await this.destroy(ref);
      throw error;
    }
    return ref;
  }

  async exec(ref: SandboxRef, command: Command): Promise<ExecRef> {
    const id = hash(command.idempotencyKey);
    const { argv, cwd = "", env = {}, maxSeconds } = command;
    const request = { argv, cwd: fromHome(cwd), env, maxSeconds };
    await this.#ask(ref, { user: 0, action: ["start", id], request });
    return { sandbox: { ...ref }, id };
  }

  async *output(ref: ExecRef, afterByte: number): AsyncGenerator<OutputChunk> {
    const action = ["follow", ref.id, String(afterByte)];
    let offset = afterByte;
    for await (const { kind, content } of this.#call(ref.sandbox, { user: 0, action })) {
      if (kind === DONE) {
        const exit = JSON.parse(content.toString()) as Omit<
          Extract<OutputChunk, { kind: "exit" }>,
          "kind"
        >;
        yield { kind: "exit", ...exit };
      } else {
        const stream = kind === STDERR ? "stderr" : "stdout";
        yield { kind: "output", stream, offset, data: new Uint8Array(content) };
        offset += content.length;
      }
    }
  }

  async kill(ref: ExecRef): Promise<void> {
    await this.#ask(ref.sandbox, { user: 0, action: ["kill", ref.id] });
  }

  async readFile(ref: SandboxRef, path: string, maxBytes: number): Promise<Uint8Array> {
    const request = { path: fromHome(path), maxBytes };
    return this.#ask(ref, { user: USER, action: ["read-file"], request }, maxBytes);
  }

  async writeFiles(ref: SandboxRef, files: FileInput[]): Promise<void> {
    requireFilePaths(files);
    await this.#ask(ref, {
      user: USER,
      action: ["write-files"],
      request: files.map(({ path, content }) => ({ path: fromHome(path), size: content.length })),
      contents: files.map(({ content }) => content),
    });
  }

  /** Kept as an image. Docker pauses the sandbox meanwhile, so that no file is half written. */
  async snapshot(ref: SandboxRef): Promise<SnapshotRef> {
    await this.#requireAlive(ref);
    const id = `artisan-snapshot:${randomUUID()}`;
    const { code, stderr } = await runDocker("commit", ref.id, id);
    if (code !== 0) throw await this.#explain(ref, stderr);
    return { kind: "snapshot", id };
  }

  /** Lasts only as long as this process. After a restart, ask for a new address. */
  async preview(ref: SandboxRef, port: number): Promise<PreviewUrl> {
    const expiresAt = Math.min(await this.#requireAlive(ref), Date.now() + MAX_PREVIEW_MS);
    const args = helperArgs(ref, { user: USER, action: ["relay", String(port)] });
    const connections = new Set<() => void>();
    const server = createServer((socket) => {
      const { child, ended } = startDocker(args);
      const close = () => {
        connections.delete(close);
        socket.destroy();
        child.kill("SIGKILL");
      };
      connections.add(close);
      socket.on("error", close).on("close", close);
      child.stdout.on("error", close);
      ended.then(
        () => socket.end(),
        () => socket.destroy(),
      );
      socket.pipe(child.stdin);
      child.stdout.pipe(socket);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject).listen(0, "127.0.0.1", resolve);
    });

    const preview: Preview = {
      sandboxId: ref.id,
      server,
      close: () => {
        clearTimeout(timer);
        this.#previews.delete(preview);
        server.close();
        for (const close of connections) close();
      },
    };
    const timer = setTimeout(preview.close, expiresAt - Date.now());
    // An open preview must not keep the harness running.
    timer.unref();
    server.unref();
    this.#previews.add(preview);
    const { port: ownPort } = server.address() as AddressInfo;
    return {
      url: `http://127.0.0.1:${String(ownPort)}/`,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  async destroy(ref: SandboxRef): Promise<void> {
    for (const preview of this.#previews) if (preview.sandboxId === ref.id) preview.close();
    if (!isContainerId(ref.id)) return;
    const removed = await runDocker("rm", "--force", "--volumes", ref.id);
    this.#expiries.delete(ref.id);
    if (removed.code === 0 || isMissing(removed)) return;
    // Docker may already be removing it, because its time was up or another call asked.
    for (let tries = 0; tries < 50; tries++) {
      if (isMissing(await runDocker("container", "inspect", ref.id))) return;
      await delay(100);
    }
    throw new SandboxError("unavailable", removed.stderr);
  }

  /** Tries it once. Docker refuses if it lacks the right itself, as rootless Docker does. */
  async #canSpareProcesses(image: string): Promise<boolean> {
    this.#sparesProcesses ??= runDocker(
      ...["run", "--rm", "--pull=never", "--network=none", "--log-driver=none"],
      ...[`--oom-score-adj=${SPARED}`, "--entrypoint=sleep", image, "0"],
    ).then(({ code, stderr }) => {
      if (code === 0) return true;
      return /oom_score_adj/.test(stderr) ? false : undefined;
    });
    const answer = await this.#sparesProcesses;
    // It failed for another reason, such as a missing image, so the next call tries again.
    if (answer === undefined) this.#sparesProcesses = undefined;
    return answer ?? true;
  }

  async #start(name: string, spec: SandboxSpec): Promise<Finished> {
    const { source, resources, maxMinutes } = spec;
    const image = source.kind === "image" ? source.name : source.id;
    const spare = await this.#canSpareProcesses(image);
    const memory = `${String(Math.round(resources.memoryGb * 1024 ** 3))}b`;
    const seconds = Math.ceil(maxMinutes * 60);
    const options = {
      name,
      hostname: "sandbox",
      user: "0",
      workdir: "/",
      cpus: String(resources.cpus),
      memory,
      // The same as the memory, which leaves no swap.
      "memory-swap": memory,
      // When memory runs out, the system then never ends what keeps the sandbox going, or a helper
      // or supervisor. Each command raises its own score, so that it is ended instead.
      ...(spare && { "oom-score-adj": SPARED }),
      "pids-limit": "4096",
      network: "none",
      "cap-drop": "ALL",
      "security-opt": "no-new-privileges",
      "log-driver": "none",
      mount: `type=volume,destination=${STATE}`,
      pull: "never",
      // The container ends itself when its time is up, even if the harness is not running.
      entrypoint: "sleep",
    };
    return runDocker(
      ...["run", "--detach", "--rm", "--init", "--no-healthcheck"],
      ...Object.entries(options).map(([option, value]) => `--${option}=${value}`),
      // What the helper needs to run commands as another user, and to kill them.
      ...["CHOWN", "SETUID", "SETGID", "KILL"].map((name) => `--cap-add=${name}`),
      ...PROXY_VARIABLES.flatMap((name) => [name, name.toLowerCase()]).map(
        (name) => `--env=${name}=`,
      ),
      `--label=${LABEL}=true`,
      `--label=${EXPIRES_LABEL}=${String(Date.now() + seconds * 1000)}`,
      image,
      String(seconds),
    );
  }

  /** Removes what did not end itself, such as a container that was made but never started. */
  async #removeExpired(): Promise<void> {
    const { stdout } = await runDocker(
      ...["container", "ls", "--all", "--no-trunc", "--filter", `label=${LABEL}`],
      ...["--format", `{{.ID}} {{.Label "${EXPIRES_LABEL}"}}`],
    );
    const expired = stdout
      .split("\n")
      .map((line) => line.split(" "))
      .filter(([id, expires]) => id && Number(expires) <= Date.now());
    await Promise.all(expired.map(([id = ""]) => this.destroy({ provider: "docker", id })));
  }

  /**
   * Fails unless the sandbox has time left, and returns when it ends. The container's own timer is
   * not enough, because it stands still while the machine sleeps.
   */
  async #requireAlive(ref: SandboxRef): Promise<number> {
    if (!isContainerId(ref.id)) throw lostError(ref);
    let expires = this.#expiries.get(ref.id);
    if (expires === undefined) {
      const format = `{{index .Config.Labels "${EXPIRES_LABEL}"}}`;
      const found = await runDocker("container", "inspect", "--format", format, ref.id);
      if (isMissing(found)) throw lostError(ref);
      if (found.code !== 0) throw new SandboxError("unavailable", found.stderr);
      expires = Number(found.stdout);
      this.#expiries.set(ref.id, expires);
    }
    if (expires > Date.now()) return expires;
    await this.destroy(ref);
    throw lostError(ref);
  }

  /** Finds out why Docker failed to do something in a sandbox. */
  async #explain(ref: SandboxRef, message: string): Promise<SandboxError> {
    // A container that is ending may be shown as running for a moment.
    for (let tries = 0; tries < 10; tries++) {
      const format = "{{.State.Running}}";
      const found = await runDocker("container", "inspect", "--format", format, ref.id);
      if (isMissing(found) || found.stdout === "false") return lostError(ref);
      if (found.code !== 0) return new SandboxError("unavailable", found.stderr);
      await delay(100);
    }
    return new SandboxError("unavailable", message || "The sandbox did not answer");
  }

  /** Makes a call that answers once, and returns the content that came with the answer. */
  async #ask(ref: SandboxRef, call: Call, maxBytes = 0): Promise<Uint8Array> {
    const parts: Buffer[] = [];
    let size = 0;
    for await (const { kind, content } of this.#call(ref, call)) {
      if (kind !== STDOUT) continue;
      size += content.length;
      if (size > maxBytes) throw new Error("The sandbox sent more than it was asked for");
      parts.push(content);
    }
    return new Uint8Array(Buffer.concat(parts));
  }

  /** Runs the helper in a sandbox, and returns its frames up to the one that says it is done. */
  async *#call(ref: SandboxRef, call: Call): AsyncGenerator<Frame> {
    await this.#requireAlive(ref);
    for (;;) {
      const { child, ended } = startDocker(helperArgs(ref, call));
      try {
        if (call.request !== undefined) {
          const request = Buffer.from(JSON.stringify(call.request));
          const length = Buffer.alloc(4);
          length.writeUInt32BE(request.length);
          // Copied first, because the caller may change its own once this returns.
          child.stdin.write(Buffer.concat([length, request, ...(call.contents ?? [])]));
        }
        for await (const frame of readFrames(child.stdout)) {
          if (frame.kind === ERROR) {
            const { code, message } = JSON.parse(frame.content.toString()) as {
              code: SandboxErrorCode | null;
              message: string;
            };
            throw code ? new SandboxError(code, message) : new Error(message);
          }
          yield frame;
          if (frame.kind === DONE) return;
        }
        const { code, stderr } = await ended;
        // What Docker returns when there is no such program. The helper never does.
        if (code === 127) throw new Error("The sandbox's image must have Node");
        // Docker refuses to start anything while it takes a snapshot, so nothing has happened yet.
        if (!/is paused/i.test(stderr)) throw await this.#explain(ref, stderr);
        await delay(100);
      } finally {
        // Closes the helper's input too, which tells it that nobody is reading.
        child.kill("SIGKILL");
      }
    }
  }
}

const isContainerId = (id: string) => /^[0-9a-f]{64}$/.test(id);
const isMissing = ({ code, stderr }: Finished) => code !== 0 && /no such container/i.test(stderr);

const helperArgs = (ref: SandboxRef, { user, action }: Call) => [
  ...["exec", "--interactive", `--user=${String(user)}:${String(user)}`, "--workdir=/", ref.id],
  ...["node", "--input-type=module", "--eval", readHelper(), ...action],
];

async function* readFrames(stream: AsyncIterable<Buffer>): AsyncGenerator<Frame> {
  let waiting: Buffer[] = [];
  let size = 0;
  let needed = HEADER_BYTES;
  for await (const chunk of stream) {
    waiting.push(chunk);
    size += chunk.length;
    if (size < needed) continue;
    let data = Buffer.concat(waiting);
    for (;;) {
      needed = HEADER_BYTES;
      if (data.length < needed) break;
      needed += data.readUInt32BE(1);
      if (data.length < needed) break;
      yield { kind: data.readUInt8(), content: data.subarray(HEADER_BYTES, needed) };
      data = data.subarray(needed);
    }
    waiting = [data];
    size = data.length;
  }
}
