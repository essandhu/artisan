import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

import {
  SANDBOX_HOME as HOME,
  SandboxError,
  type Command,
  type ExecRef,
  type FileInput,
  type OutputChunk,
  type PreviewUrl,
  type SandboxProvider,
  type SandboxRef,
  type SandboxSpec,
  type SnapshotRef,
} from "@artisan/core";

import { runDocker, startDocker, type Finished } from "./docker-cli.ts";
import { readFrames, type Frame } from "./docker-frames.ts";
import { EgressProxy, PROXY_PORT } from "./egress-proxy.ts";
import { requireFilePaths } from "./paths.ts";

// Keep these the same as in docker-helper.ts.
const STDOUT = 1;
const STDERR = 2;
const DONE = 3;
const ERROR = 4;
const USER = 1000;
const STATE = "/artisan";
const PORT_IN_USE = 4;
const PORT_TAKEN = 5;

/** How often a create tries again after it finds an old sandbox with the same key. */
const MAX_STARTS = 3;
/** How long a create waits for a container whose name is taken but which Docker does not show. */
const MAX_HIDDEN_MS = 10_000;
const MAX_PREVIEW_MS = 60 * 60_000;
/** On every sandbox, and on the snapshots made from one. */
const LABEL = "artisan.sandbox";
const EXPIRES_LABEL = "artisan.expires";
/** What the sandbox may reach, so that a harness that restarts can serve it again. Holds no keys. */
const NETWORK_LABEL = "artisan.network";
/** How long to wait before looking whether another harness still serves the sandbox. */
const PROXY_TAKEN_MS = 5000;
/**
 * Docker copies these from the developer's own settings into each new container, and a proxy's
 * address can hold a password. Setting them here replaces that.
 */
const PROXY_VARIABLES = ["HTTP_PROXY", "HTTPS_PROXY", "FTP_PROXY", "NO_PROXY", "ALL_PROXY"];

/**
 * When memory runs out, the system then never ends what keeps the sandbox going, or a helper or
 * supervisor. The right lets a supervisor give its command a higher score, which that cannot undo.
 */
const SPARE = ["--oom-score-adj=-1000", "--cap-add=SYS_RESOURCE"];

/** Variables an image might set that make Node, or any program, load a file a command can change. */
const LOADING_VARIABLES = ["NODE_OPTIONS", "LD_PRELOAD", "LD_LIBRARY_PATH"];
/**
 * For everything that starts from an image, even for a moment. An image made from a snapshot holds
 * what commands left there, so its first program must not be one that they could have replaced.
 */
const RESTRICTED = [
  ...["--rm", "--pull=never", "--user=0", "--workdir=/", "--network=none", "--log-driver=none"],
  ...["--cap-drop=ALL", "--security-opt=no-new-privileges", "--pids-limit=4096"],
  ...["--no-healthcheck", "--entrypoint=/bin/sleep", "--env=LD_PRELOAD=", "--env=LD_LIBRARY_PATH="],
];
const NO_NODE = 3;
/**
 * Prints where Node is. It passes over one that user 1000 could replace, by the file or by any
 * folder above it, because root is about to run it.
 */
const FIND_NODE = `folders=$PATH
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
set -f
IFS=:
is_safe() {
  place=$1
  while :; do
    set -- $(stat -c %u:%g:%a "$place") || return 1
    [ $# = 3 ] && [ "$1" != ${String(USER)} ] && [ $((0$3 & 2)) = 0 ] || return 1
    [ "$2" != ${String(USER)} ] || [ $((0$3 & 16)) = 0 ] || return 1
    [ "$place" != / ] || return 0
    place=$(dirname "$place")
  done
}
for folder in $folders; do
  case $folder in /*) ;; *) continue ;; esac
  [ -x "$folder/node" ] || continue
  node=$(readlink -f "$folder/node")
  is_safe "$node" || continue
  # An old one could not run the helper.
  if "$node" -e 'process.exit(parseInt(process.versions.node) < 18 ? 1 : 0)'; then echo "$node"; exit; fi
done
exit ${String(NO_NODE)}`;

let helper: string | undefined;
/** The program that does each call's work inside the sandbox. */
const readHelper = () =>
  (helper ??= stripTypeScriptTypes(
    readFileSync(new URL("./docker-helper.ts", import.meta.url), "utf8"),
  ));

const hash = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, 32);
const nameOf = (key: string) => `artisan-${hash(key)}`;
const NAME = /^artisan-[0-9a-f]{32}$/;
const lostError = (ref: SandboxRef) => new SandboxError("lost", `Sandbox ${ref.id} is gone`);
/** Not made any simpler, so that the sandbox itself looks up every part of it. */
const fromHome = (path: string) => (path.startsWith("/") ? path : `${HOME}/${path}`);

interface Call {
  action: string[];
  request?: unknown;
  /** Sent after the request. */
  contents?: Uint8Array[];
}

interface Facts {
  /** When its time is up. */
  expires: number;
  /** Nothing if it has no way out. */
  network: Network | undefined;
}

/** What joins a sandbox to the egress proxy. */
interface Wire {
  /** Settles once programs in the sandbox can use the proxy. */
  ready: Promise<undefined>;
  close: () => void;
}

interface Preview {
  sandboxId: string;
  server: Server;
  close: () => void;
}

type Network = SandboxSpec["network"];

/**
 * Runs each sandbox as a container on this machine. The image needs Node 18 or later, `sh` and
 * `sleep`. Commands run as user 1000, without root's powers. There is no network at all. If the
 * spec lists hosts or credentials, a program in the sandbox passes connections to the egress proxy,
 * which runs here. All state is in Docker, so a new provider finds the same sandboxes.
 */
export class DockerSandboxProvider implements SandboxProvider {
  readonly #proxy: EgressProxy;
  readonly #wires = new Map<string, Wire>();
  /** The ids of sandboxes that may not use the proxy any more. */
  readonly #cutOff = new Set<string>();
  /** By the sandbox's id. These never change. */
  readonly #facts = new Map<string, Facts>();
  /** Where Node is in each sandbox, by its id. */
  readonly #nodes = new Map<string, string>();
  readonly #previews = new Set<Preview>();
  /** Whether this Docker lets a container's own processes be spared when memory runs out. */
  readonly #proxyStartMs: number;
  #sparesProcesses: Promise<boolean | undefined> | undefined;

  /** A call fails if a sandbox's programs cannot use the proxy within `proxyStartMs`. */
  constructor(proxy = new EgressProxy(), { proxyStartMs = 30_000 } = {}) {
    this.#proxy = proxy;
    this.#proxyStartMs = proxyStartMs;
  }

  async create(spec: SandboxSpec): Promise<SandboxRef> {
    this.#proxy.check(spec.network);
    void this.#removeExpired().catch(() => undefined);

    const name = nameOf(spec.idempotencyKey);
    const { id, status } = await this.#startOrFind(name, spec);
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
      await this.#ask(ref, { action: ["set-up"] });
      await this.#refuseVolumes(ref);
      await this.#joinProxy(ref);
    } catch (error) {
      // A retry may still finish what an unavailable Docker did not.
      if (!(error instanceof SandboxError)) await this.destroy(ref);
      throw error;
    }
    return ref;
  }

  async exec(ref: SandboxRef, command: Command): Promise<ExecRef> {
    const id = hash(command.idempotencyKey);
    const { argv, cwd = "", maxSeconds } = command;
    const network = await this.#joinProxy(ref);
    const env = { ...(network && this.#proxy.variables(network)), ...command.env };
    const request = { argv, cwd: fromHome(cwd), env, maxSeconds };
    await this.#ask(ref, { action: ["start", id], request });
    return { sandbox: { ...ref }, id };
  }

  async *output(ref: ExecRef, afterByte: number): AsyncGenerator<OutputChunk> {
    // After a restart, this may be the first call for a command that needs the proxy.
    await this.#joinProxy(ref.sandbox);
    const action = ["follow", ref.id, String(afterByte)];
    let offset = afterByte;
    for await (const { kind, content } of this.#call(ref.sandbox, { action })) {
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
    await this.#ask(ref.sandbox, { action: ["kill", ref.id] });
  }

  async readFile(ref: SandboxRef, path: string, maxBytes: number): Promise<Uint8Array> {
    const request = { path: fromHome(path), maxBytes };
    return this.#ask(ref, { action: ["read-file"], request }, maxBytes);
  }

  async writeFiles(ref: SandboxRef, files: FileInput[]): Promise<void> {
    requireFilePaths(files);
    await this.#ask(ref, {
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
    const { expires } = await this.#requireAlive(ref);
    const expiresAt = Math.min(expires, Date.now() + MAX_PREVIEW_MS);
    // Something else may have removed it, and nothing below would notice.
    const format = "{{.State.Running}}";
    const found = await runDocker("container", "inspect", "--format", format, ref.id);
    if (found.stdout !== "true") throw await this.#explain(ref, found.stderr);

    const args = helperArgs(ref, await this.#findNode(ref), ["relay", String(port)]);
    const connections = new Set<() => void>();
    const server = createServer((socket) => {
      let started: ReturnType<typeof startDocker>;
      try {
        started = startDocker(args);
      } catch {
        socket.destroy();
        return;
      }
      const { child, ended } = started;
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

  /**
   * Closes a sandbox's only way out, until it is gone. What runs in it goes on, but can reach
   * nothing and so spend nothing. Only this provider knows of it, and not one made after a restart.
   */
  cutOff(ref: SandboxRef): void {
    this.#cutOff.add(ref.id);
    this.#wires.get(ref.id)?.close();
  }

  async destroy(ref: SandboxRef): Promise<void> {
    for (const preview of this.#previews) if (preview.sandboxId === ref.id) preview.close();
    this.#wires.get(ref.id)?.close();
    if (!isContainerId(ref.id)) return;
    const removed = await runDocker("rm", "--force", "--volumes", ref.id);
    this.#facts.delete(ref.id);
    this.#nodes.delete(ref.id);
    if (removed.code === 0 || isMissing(removed)) return;
    // Docker may already be removing it, because its time was up or another call asked.
    for (let tries = 0; tries < 50; tries++) {
      if (isMissing(await runDocker("container", "inspect", ref.id))) return;
      await delay(100);
    }
    throw new SandboxError("unavailable", removed.stderr);
  }

  /** Docker leaves volumes out of a snapshot, so work in one would be lost without a word. */
  async #refuseVolumes(ref: SandboxRef): Promise<void> {
    const format = "{{range .Mounts}}{{.Destination}} {{end}}";
    const found = await runDocker("container", "inspect", "--format", format, ref.id);
    if (found.code !== 0) throw await this.#explain(ref, found.stderr);
    const others = found.stdout.split(" ").filter((folder) => folder !== "" && folder !== STATE);
    if (others.length > 0) {
      throw new Error(`The sandbox's image must not declare a volume: ${others.join(", ")}`);
    }
  }

  async #startOrFind(name: string, spec: SandboxSpec) {
    let tries = 0;
    let hiddenUntil: number | undefined;
    for (;;) {
      let started = await this.#start(name, spec);
      if (spec.source.kind === "image" && /no such image/i.test(started.stderr)) {
        const pulled = await runDocker("pull", "--quiet", spec.source.name);
        if (pulled.code !== 0) throw new SandboxError("unavailable", pulled.stderr);
        started = await this.#start(name, spec);
      }

      // Looks by name even after a failure, because an earlier call may have made it.
      const format = `{{.Id}} {{.State.Status}} {{index .Config.Labels "${EXPIRES_LABEL}"}}`;
      const found = await runDocker("container", "inspect", "--format", format, name);
      if (found.code === 0) {
        const [id = "", status = "", expires] = found.stdout.split(" ");
        const isOver =
          Number(expires) <= Date.now() || ["exited", "removing", "dead"].includes(status);
        if (!isOver) return { id, status };
        // An earlier sandbox had this key, and is only waiting to be removed.
        await this.destroy({ provider: "docker", id });
      } else if (!isMissing(found)) {
        throw new SandboxError("unavailable", found.stderr);
      } else if (started.code !== 0) {
        if (!/already in use/i.test(started.stderr)) {
          throw new Error(`Docker could not create the sandbox: ${started.stderr}`);
        }
        // Docker takes the name first, so another call's container may not be shown yet.
        hiddenUntil ??= Date.now() + MAX_HIDDEN_MS;
        if (Date.now() >= hiddenUntil) throw new SandboxError("unavailable", started.stderr);
        await delay(100);
        continue;
      }
      if (++tries === MAX_STARTS) throw new SandboxError("lost", "The sandbox ended at once");
    }
  }

  /** Tries it once. Docker refuses if it lacks the right itself, as rootless Docker does. */
  async #canSpareProcesses(image: string): Promise<boolean> {
    this.#sparesProcesses ??= runDocker(
      ...["run", ...RESTRICTED, "--memory=64m", ...SPARE, image, "0"],
    ).then(({ code, stderr }) => {
      if (code === 0) return true;
      return /oom_score_adj|capabilit/i.test(stderr) ? false : undefined;
    });
    const answer = await this.#sparesProcesses.catch((error: unknown) => {
      this.#sparesProcesses = undefined;
      throw error;
    });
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
      cpus: String(resources.cpus),
      memory,
      // The same as the memory, which leaves no swap.
      "memory-swap": memory,
      mount: `type=volume,destination=${STATE}`,
    };
    return runDocker(
      ...["run", "--detach", "--init", ...RESTRICTED],
      ...Object.entries(options).map(([option, value]) => `--${option}=${value}`),
      // What the helper needs to run commands as another user, and to kill them.
      ...["CHOWN", "SETUID", "SETGID", "KILL"].map((name) => `--cap-add=${name}`),
      ...(spare ? SPARE : []),
      ...PROXY_VARIABLES.flatMap((name) => [name, name.toLowerCase()]).map(
        (name) => `--env=${name}=`,
      ),
      `--label=${LABEL}=true`,
      `--label=${EXPIRES_LABEL}=${String(Date.now() + seconds * 1000)}`,
      // Always, because an image made from a snapshot has the label of the sandbox it was made from.
      `--label=${NETWORK_LABEL}=${hasWayOut(spec.network) ? JSON.stringify(spec.network) : ""}`,
      image,
      // The container ends itself when its time is up, even if the harness is not running.
      String(seconds),
    );
  }

  /** Removes what did not end itself, such as a container that was made but never started. */
  async #removeExpired(): Promise<void> {
    const { stdout } = await runDocker(
      ...["container", "ls", "--all", "--no-trunc", "--filter", `label=${LABEL}`],
      ...["--format", `{{.ID}} {{.Names}} {{.Label "${EXPIRES_LABEL}"}}`],
    );
    const expired = stdout
      .split("\n")
      .map((line) => line.split(" "))
      // A container that a person started from a snapshot has the same labels, but not such a name.
      .filter(([, name = "", expires]) => NAME.test(name) && Number(expires) <= Date.now());
    await Promise.all(expired.map(([id = ""]) => this.destroy({ provider: "docker", id })));
  }

  /**
   * Fails unless the sandbox has time left. The container's own timer is not enough, because it
   * stands still while the machine sleeps.
   */
  async #requireAlive(ref: SandboxRef): Promise<Facts> {
    if (!isContainerId(ref.id)) throw lostError(ref);
    let facts = this.#facts.get(ref.id);
    if (facts === undefined) {
      const labels = [EXPIRES_LABEL, NETWORK_LABEL];
      const format = labels.map((label) => `{{index .Config.Labels "${label}"}}`).join("\n");
      const found = await runDocker("container", "inspect", "--format", format, ref.id);
      if (isMissing(found)) throw lostError(ref);
      if (found.code !== 0) throw new SandboxError("unavailable", found.stderr);
      const [expires, network = ""] = found.stdout.split("\n");
      facts = {
        expires: Number(expires),
        network: network === "" ? undefined : (JSON.parse(network) as Network),
      };
      this.#facts.set(ref.id, facts);
    }
    if (facts.expires > Date.now()) return facts;
    await this.destroy(ref);
    throw lostError(ref);
  }

  /** Makes sure that the sandbox can use the proxy, if it may, and returns what it can reach. */
  async #joinProxy(ref: SandboxRef): Promise<Network | undefined> {
    const { network } = await this.#requireAlive(ref);
    if (!network) return undefined;
    if (this.#cutOff.has(ref.id)) return network;
    let wire = this.#wires.get(ref.id);
    if (!wire) {
      wire = this.#layWire(ref, network);
      this.#wires.set(ref.id, wire);
    }
    await wire.ready;
    return network;
  }

  /** Joins a sandbox to the proxy, and does so again whenever that breaks, until it is gone. */
  #layWire(ref: SandboxRef, network: Network): Wire {
    const closing = new AbortController();
    const { signal } = closing;
    const { promise: ready, resolve, reject } = Promise.withResolvers<undefined>();
    // A call that waits for it sees the failure.
    ready.catch(() => undefined);
    let isReady = false;
    let problem: unknown = new SandboxError(
      "unavailable",
      "The egress proxy did not start in time",
    );
    // Whatever holds it up. Later, no call is waiting, and Docker may take as long as it needs.
    const timer = setTimeout(() => {
      close(problem);
    }, this.#proxyStartMs);
    const onReady = () => {
      isReady = true;
      clearTimeout(timer);
      resolve(undefined);
    };
    const close = (error: unknown) => {
      clearTimeout(timer);
      if (this.#wires.get(ref.id) === wire) this.#wires.delete(ref.id);
      reject(error);
      closing.abort();
    };
    const wire: Wire = {
      ready,
      close: () => {
        close(lostError(ref));
      },
    };
    const keep = async () => {
      while (!signal.aborted) {
        let wait = 100;
        try {
          if (await this.#serveProxy(ref, network, onReady, signal)) {
            // Another harness is serving it. This one takes over if that one ends.
            onReady();
            wait = PROXY_TAKEN_MS;
          }
        } catch (error) {
          if (error instanceof SandboxError && error.code === "lost") close(error);
          problem = error;
          wait = 1000;
        }
        // Like the proxy itself, this keeps the harness running only while a call waits for it.
        await delay(wait, undefined, { ref: !isReady, signal }).catch(() => undefined);
      }
    };
    void keep();
    return wire;
  }

  /** Serves a sandbox until that breaks. Returns whether something else had the port already. */
  async #serveProxy(
    ref: SandboxRef,
    network: Network,
    onReady: () => void,
    signal: AbortSignal,
  ): Promise<boolean> {
    const node = await this.#findNode(ref);
    const { child, ended } = startDocker(
      helperArgs(ref, node, ["serve-proxy", String(PROXY_PORT)]),
    );
    const wire = Duplex.from({ readable: child.stdout, writable: child.stdin });
    // It breaks when the helper ends, and `ended` tells why.
    wire.on("error", () => undefined);
    let stop = () => {};
    const end = () => child.kill("SIGKILL");
    signal.addEventListener("abort", end);
    if (signal.aborted) end();
    try {
      stop = this.#proxy.serve(wire, network, () => {
        // An open sandbox must not keep the harness running once no call is waiting for it.
        child.unref();
        for (const pipe of [child.stdin, child.stdout, child.stderr]) (pipe as Socket).unref();
        onReady();
      });
      const { code, stderr } = await ended;
      if (code === PORT_IN_USE) return true;
      if (code === PORT_TAKEN) {
        const message = `Port ${String(PROXY_PORT)}, where the egress proxy must listen, is held by another program in the sandbox`;
        throw new SandboxError("unavailable", message);
      }
      if (code !== 0 && !isPaused(stderr)) throw await this.#explain(ref, stderr);
      return false;
    } finally {
      signal.removeEventListener("abort", end);
      stop();
      // Otherwise a helper that nothing serves would keep the port, and look like another harness.
      end();
    }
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

  /** Also fails if the sandbox's time is up, so every call to a sandbox begins with this. */
  async #findNode(ref: SandboxRef): Promise<string> {
    for (;;) {
      // Each time, because a sandbox that stays paused cannot end itself.
      await this.#requireAlive(ref);
      const known = this.#nodes.get(ref.id);
      if (known !== undefined) return known;
      const { code, stdout, stderr } = await runDocker(
        ...execArgs(ref),
        ...["/bin/sh", "-c", FIND_NODE],
      );
      if (code === 0 && stdout.startsWith("/")) {
        this.#nodes.set(ref.id, stdout);
        return stdout;
      }
      if (code === NO_NODE) {
        throw new Error(
          `The sandbox's image must have Node 18 or later, where user ${String(USER)} cannot change it`,
        );
      }
      if (!isPaused(stderr)) throw await this.#explain(ref, stderr);
      await delay(100);
    }
  }

  /** Runs the helper in a sandbox, and returns its frames up to the one that says it is done. */
  async *#call(ref: SandboxRef, call: Call): AsyncGenerator<Frame> {
    for (;;) {
      const node = await this.#findNode(ref);
      const { child, ended } = startDocker(helperArgs(ref, node, call.action));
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
              code: string | null;
              message: string;
            };
            throw isHelperCode(code) ? new SandboxError(code, message) : new Error(message);
          }
          yield frame;
          if (frame.kind === DONE) return;
        }
        const { stderr } = await ended;
        // Docker refuses to start anything while it takes a snapshot, so nothing has happened yet.
        if (!isPaused(stderr)) throw await this.#explain(ref, stderr);
        await delay(100);
      } finally {
        // Closes the helper's input too, which tells it that nobody is reading.
        child.kill("SIGKILL");
      }
    }
  }
}

/** Only Docker itself can say that a sandbox is lost. */
const HELPER_CODES = ["unavailable", "file_not_found", "file_too_large"] as const;
const isHelperCode = (code: string | null): code is (typeof HELPER_CODES)[number] =>
  HELPER_CODES.some((known) => known === code);

const hasWayOut = ({ allowedHosts, injectedCredentials, lookupsFor }: Network) =>
  allowedHosts.length + injectedCredentials.length > 0 || lookupsFor !== undefined;

const isContainerId = (id: string) => /^[0-9a-f]{64}$/.test(id);
const isMissing = ({ code, stderr }: Finished) => code !== 0 && /no such container/i.test(stderr);

const isPaused = (stderr: string) => /is paused/i.test(stderr);

/** As root, because a command could change the answers of a process of its own user. */
const execArgs = (ref: SandboxRef) => [
  ...["exec", "--interactive", "--user=0:0", "--workdir=/"],
  ...LOADING_VARIABLES.map((name) => `--env=${name}=`),
  ref.id,
];
const helperArgs = (ref: SandboxRef, node: string, action: string[]) => [
  ...execArgs(ref),
  ...[node, "--input-type=module", "--eval", readHelper(), ...action],
];
