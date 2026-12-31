import { randomUUID } from "node:crypto";
import { posix } from "node:path";

import {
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

import { FakeCommand } from "./fake-command.ts";
import { standardPrograms, type FakeProgram } from "./fake-programs.ts";
import { requireFilePaths } from "./paths.ts";
import { limitTimer } from "./timer.ts";

const HOME = "/workspace";

/** Absolute paths and contents. The contents are never changed in place, only replaced. */
type Files = Map<string, Uint8Array>;

interface FakeSandbox {
  ref: SandboxRef;
  files: Files;
  /** By idempotency key. */
  commands: Map<string, { ref: ExecRef; command: FakeCommand }>;
  timeLimit: NodeJS.Timeout;
}

/** Always copies. A `Buffer` would not, because its `slice` shares memory with the original. */
const toBytes = (data: string | Uint8Array) =>
  typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);

/** Folders exist only through the files in them, apart from the one where commands start. */
const isFolder = (files: Files, path: string) =>
  path === "/" || path === HOME || [...files.keys()].some((file) => file.startsWith(`${path}/`));

/**
 * Looks up each part of a path in turn, as a real system does, so `a.txt/..` leads nowhere. Returns
 * nothing if a part on the way is not a folder. The last part need not exist.
 */
function lookUp(files: Files, from: string, path: string): string | undefined {
  let place = path.startsWith("/") ? "/" : from;
  for (const part of path.split("/")) {
    if (!isFolder(files, place)) return undefined;
    place = posix.resolve(place, part);
  }
  return place;
}

/** Creates missing folders, and throws where a real file system would refuse the path. */
function writeFile(files: Files, from: string, path: string, content: string | Uint8Array) {
  requireFilePaths([{ path }]);
  const target = posix.resolve(from, path);
  if (isFolder(files, target)) throw new Error(`${path} is a folder`);
  for (let parent = posix.dirname(target); parent !== "/"; parent = posix.dirname(parent)) {
    if (files.has(parent)) throw new Error(`cannot write ${path}, because ${parent} is a file`);
  }
  files.set(target, toBytes(content));
}

/**
 * Keeps sandboxes in memory for tests, and runs nothing real. Commands are small functions: a few
 * standard tools, plus the `programs` a test supplies. Resources and network rules are ignored.
 */
export class FakeSandboxProvider implements SandboxProvider {
  /** Set to false to make every call fail as `unavailable`, as when the provider is down. */
  available = true;

  readonly #programs: Map<string, FakeProgram>;
  /** By idempotency key. Kept after a sandbox is gone, so a late retry does not make another. */
  readonly #created = new Map<string, SandboxRef>();
  readonly #sandboxes = new Map<string, FakeSandbox>();
  readonly #snapshots = new Map<string, Files>();

  constructor(options: { programs?: Record<string, FakeProgram> } = {}) {
    this.#programs = new Map(Object.entries({ ...standardPrograms, ...options.programs }));
  }

  create(spec: SandboxSpec): Promise<SandboxRef> {
    return this.#call(() => {
      const existing = this.#created.get(spec.idempotencyKey);
      if (existing) return { ...existing };

      const ref = { provider: "fake", id: randomUUID() };
      const timeLimit = limitTimer(() => {
        this.lose(ref);
      }, spec.maxMinutes * 60_000);
      // An unused sandbox must not keep the process alive.
      timeLimit.unref();
      const files = this.#startingFiles(spec.source);
      this.#sandboxes.set(ref.id, { ref, files, commands: new Map(), timeLimit });
      this.#created.set(spec.idempotencyKey, ref);
      return { ...ref };
    });
  }

  exec(ref: SandboxRef, command: Command): Promise<ExecRef> {
    return this.#call(() => {
      const sandbox = this.#find(ref);
      const existing = sandbox.commands.get(command.idempotencyKey);
      if (existing) return structuredClone(existing.ref);

      const started = {
        ref: { sandbox: sandbox.ref, id: randomUUID() },
        command: new FakeCommand(command.maxSeconds),
      };
      sandbox.commands.set(command.idempotencyKey, started);
      void this.#run(sandbox, command, started.command);
      return structuredClone(started.ref);
    });
  }

  async *output(ref: ExecRef, afterByte: number): AsyncGenerator<OutputChunk> {
    const command = await this.#call(() => this.#findCommand(ref));
    yield* command.read(afterByte);
  }

  kill(ref: ExecRef): Promise<void> {
    return this.#call(() => {
      this.#findCommand(ref).end({ kind: "exit", code: null, reason: "killed" });
    });
  }

  readFile(ref: SandboxRef, path: string, maxBytes: number): Promise<Uint8Array> {
    return this.#call(() => {
      const { files } = this.#find(ref);
      const content = files.get(lookUp(files, HOME, path) ?? "");
      if (!content) throw new SandboxError("file_not_found", `${path} does not exist`);
      if (content.length > maxBytes) {
        throw new SandboxError("file_too_large", `${path} is over ${String(maxBytes)} bytes`);
      }
      return content.slice();
    });
  }

  writeFiles(ref: SandboxRef, files: FileInput[]): Promise<void> {
    return this.#call(() => {
      const sandbox = this.#find(ref);
      requireFilePaths(files);
      for (const { path, content } of files) {
        writeFile(sandbox.files, HOME, path, content);
      }
    });
  }

  snapshot(ref: SandboxRef): Promise<SnapshotRef> {
    return this.#call(() => {
      const id = randomUUID();
      this.#snapshots.set(id, new Map(this.#find(ref).files));
      return { kind: "snapshot", id };
    });
  }

  /** The address leads nowhere, because nothing real is running. */
  preview(ref: SandboxRef, port: number): Promise<PreviewUrl> {
    return this.#call(() => ({
      url: `https://${String(port)}-${this.#find(ref).ref.id}.preview.invalid/`,
      expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    }));
  }

  destroy(ref: SandboxRef): Promise<void> {
    return this.#call(() => {
      this.lose(ref);
    });
  }

  /** Makes a sandbox disappear, as when its machine dies. */
  lose(ref: SandboxRef): void {
    const sandbox = this.#sandboxes.get(ref.id);
    if (!sandbox) return;
    this.#sandboxes.delete(ref.id);
    clearTimeout(sandbox.timeLimit);
    for (const { command } of sandbox.commands.values()) command.lose(lostError(ref));
  }

  /** Does the work later, as a real provider would, and turns what it throws into a rejection. */
  #call<T>(work: () => T): Promise<T> {
    return Promise.resolve().then(() => {
      if (!this.available) throw new SandboxError("unavailable", "The fake provider is down");
      return work();
    });
  }

  #find(ref: SandboxRef): FakeSandbox {
    const sandbox = this.#sandboxes.get(ref.id);
    if (!sandbox) throw lostError(ref);
    return sandbox;
  }

  #findCommand(ref: ExecRef): FakeCommand {
    for (const started of this.#find(ref.sandbox).commands.values()) {
      if (started.ref.id === ref.id) return started.command;
    }
    throw new Error(`Sandbox ${ref.sandbox.id} never ran command ${ref.id}`);
  }

  #startingFiles(source: SandboxSpec["source"]): Files {
    if (source.kind === "image") return new Map();
    const files = this.#snapshots.get(source.id);
    if (!files) throw new Error(`There is no snapshot ${source.id}`);
    return new Map(files);
  }

  async #run(sandbox: FakeSandbox, { argv, cwd, env }: Command, command: FakeCommand) {
    const { signal } = command;
    // A trailing slash makes the last part be looked up too.
    const folder = lookUp(sandbox.files, HOME, `${cwd ?? "."}/`);

    const run = async (folder: string, [name = "", ...args]: string[]): Promise<number> => {
      signal.throwIfAborted();
      const program = this.#programs.get(name);
      if (!program) {
        command.write("stderr", toBytes(`${name}: not found\n`));
        return 127;
      }
      return program({
        args,
        cwd: folder,
        // Without what every object inherits, which is not a variable.
        env: Object.assign(Object.create(null), env) as Record<string, string>,
        signal,
        stdout: (data) => {
          command.write("stdout", toBytes(data));
        },
        stderr: (data) => {
          command.write("stderr", toBytes(data));
        },
        read: (path) => {
          signal.throwIfAborted();
          return sandbox.files.get(lookUp(sandbox.files, folder, path) ?? "")?.slice();
        },
        write: (path, content) => {
          signal.throwIfAborted();
          writeFile(sandbox.files, folder, path, content);
        },
        isFolder: (path) => {
          signal.throwIfAborted();
          return lookUp(sandbox.files, folder, `${path}/`) !== undefined;
        },
        hasProgram: (other) => this.#programs.has(other),
        run: (other) => run(folder, other),
      });
    };

    try {
      if (folder === undefined) throw new Error(`there is no folder ${String(cwd)}`);
      command.end({ kind: "exit", code: await run(folder, argv), reason: "exited" });
    } catch (error) {
      // A program that was cut off has already ended.
      if (signal.aborted) return;
      command.write("stderr", toBytes(`${String(error)}\n`));
      command.end({ kind: "exit", code: 1, reason: "exited" });
    }
  }
}

const lostError = (ref: SandboxRef) => new SandboxError("lost", `Sandbox ${ref.id} is gone`);
