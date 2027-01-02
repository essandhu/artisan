/** What the trial of task 16 needs from a service that runs sandboxes. Not the real provider. */
export interface TrialHost {
  readonly name: string;
  /** What a sandbox with 2 CPUs and 4 GB costs at list prices, in US dollars. */
  price(use: { seconds: number; cpuSeconds: number }): number;
  /** The kinds of snapshot it offers. Taking the last one may end the sandbox. */
  readonly snapshotKinds: readonly string[];
  /** Whether it can send requests for a host to an HTTP address of ours instead. */
  readonly canForward: boolean;
  /** Makes the two images ready to start from. */
  prepare(say: (line: string) => void): Promise<void>;
  create(spec: TrialSpec): Promise<TrialSandbox>;
  isRunning(sandboxId: string): Promise<boolean>;
  /** Starts a command and returns its id without waiting for it. */
  start(sandboxId: string, script: string, onOutput: (text: string) => void): Promise<string>;
  /** Picks up a command that another process started. Returns its exit code. */
  follow(
    sandboxId: string,
    commandId: string,
    onOutput: (text: string) => void,
  ): Promise<number | null>;
  deleteSnapshot(id: string): Promise<void>;
  /** Removes the sandboxes and secrets that an earlier trial left. Returns how many. */
  cleanUp(): Promise<number>;
}

export interface TrialSpec {
  /** Artisan's agent image, one where Docker can be used, or a snapshot. */
  from: "agent" | "docker" | { snapshot: string };
  network: TrialNetwork;
  /** The service ends the sandbox after this, whatever happens to the trial. */
  seconds: number;
}

/** What a sandbox may reach. Everything that is not listed has to be refused. */
export type TrialNetwork =
  | "open"
  | {
      allow: string[];
      /** Adds a header to requests to a host, outside the sandbox. */
      inject?: { host: string; header: string; value: string };
      /** Sends requests for a host to another address. */
      forward?: { host: string; to: string };
    };

/** The service answered that it does not take this kind of snapshot. A lost connection is not that. */
export class SnapshotRefused extends Error {}

export interface TrialSandbox {
  readonly id: string;
  /** How much of its start went into writing host names into it, on a host that needs that. */
  readonly secondsForNames?: number;
  /** Runs a shell script to its end, also if it fails. */
  run(script: string, options?: { root?: boolean }): Promise<Finished>;
  write(path: string, content: Uint8Array): Promise<void>;
  /** Throws `SnapshotRefused` if another kind may still work. */
  snapshot(kind: string): Promise<string>;
  /** Returns the CPU time that the service counted, if it says so. */
  destroy(): Promise<{ cpuSeconds?: number }>;
}

export interface Finished {
  code: number | null;
  stdout: string;
  stderr: string;
}

export const CPUS = 2;
export const MEMORY_GB = 4;
