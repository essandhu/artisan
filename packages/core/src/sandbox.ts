import type { ChargedTo } from "./model-use.ts";

/** Where commands start by default, in every provider. The repo's files go there. */
export const SANDBOX_HOME = "/workspace";

/**
 * Where code runs. Everything that comes back from a sandbox is untrusted.
 *
 * Once a sandbox is gone, every call that uses it fails with `lost`, except `destroy`. Relative
 * paths start from the folder where commands start by default. The rules every provider must keep
 * are tested in `packages/sandbox/test/provider.test.ts`.
 */
export interface SandboxProvider {
  /** A retry with the same key returns the same sandbox, for as long as that sandbox exists. */
  create(spec: SandboxSpec): Promise<SandboxRef>;
  /**
   * Starts a command without waiting for it. A retry with the same key returns the same command.
   * It ends when its program does, and what it left running in the background may be killed then.
   */
  exec(ref: SandboxRef, command: Command): Promise<ExecRef>;
  /**
   * Streams a command's output from a byte offset, so a restarted server can reattach.
   * The last chunk is always the exit, even when the command ended earlier.
   */
  output(ref: ExecRef, afterByte: number): AsyncIterable<OutputChunk>;
  /** Stops one command and keeps the sandbox. Does nothing if the command has ended. */
  kill(ref: ExecRef): Promise<void>;
  /** Fails with `file_too_large` rather than returning part of a file. */
  readFile(ref: SandboxRef, path: string, maxBytes: number): Promise<Uint8Array>;
  /**
   * Creates missing folders and replaces existing files. Refuses all of them if a path does not
   * plainly name a file, such as `new/../a.txt`.
   */
  writeFiles(ref: SandboxRef, files: FileInput[]): Promise<void>;
  snapshot(ref: SandboxRef): Promise<SnapshotRef>;
  preview(ref: SandboxRef, port: number): Promise<PreviewUrl>;
  /** Does nothing if the sandbox is already gone. */
  destroy(ref: SandboxRef): Promise<void>;
}

export interface SandboxSpec {
  idempotencyKey: string;
  source: SnapshotRef | ImageRef;
  resources: { cpus: number; memoryGb: number };
  network: {
    allowedHosts: string[];
    injectedCredentials: CredentialRef[];
    /** Set if programs in it may ask the harness to look something up, which this attempt pays for. */
    lookupsFor?: ChargedTo;
  };
  maxMinutes: number;
}

/** References hold plain data, so they can be stored and used after a restart. */
export interface SandboxRef {
  provider: string;
  id: string;
}

export interface ExecRef {
  sandbox: SandboxRef;
  id: string;
}

export interface SnapshotRef {
  kind: "snapshot";
  id: string;
}

export interface ImageRef {
  kind: "image";
  name: string;
}

/** Names a credential the egress proxy adds to requests to `host`. Never holds its value. */
export interface CredentialRef {
  name: string;
  host: string;
  /** Needed for one that costs money to use. */
  chargedTo?: ChargedTo;
}

export interface Command {
  idempotencyKey: string;
  argv: string[];
  cwd?: string;
  env?: Record<string, string>;
  maxSeconds: number;
}

export type OutputChunk =
  | {
      kind: "output";
      stream: "stdout" | "stderr";
      /** Position of the first byte, counted across both streams together. */
      offset: number;
      data: Uint8Array;
    }
  /** `code` is null when the command was killed or timed out. */
  | { kind: "exit"; code: number | null; reason: "exited" | "killed" | "timed_out" };

export interface FileInput {
  path: string;
  content: Uint8Array;
}

export interface PreviewUrl {
  url: string;
  expiresAt: string;
}

export type SandboxErrorCode = "lost" | "unavailable" | "file_not_found" | "file_too_large";

/** `lost` means this sandbox is gone. `unavailable` means the provider may work on a retry. */
export class SandboxError extends Error {
  override readonly name = "SandboxError";
  readonly code: SandboxErrorCode;

  constructor(code: SandboxErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
  }
}
