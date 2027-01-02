import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { removeSecrets } from "@artisan/core";

import type { TrialHost, TrialSandbox, TrialSpec } from "./host.ts";

export type Part = { result: unknown } | { error: string };

interface Notes {
  host: string;
  parts: Record<string, Part>;
  /** Until a sandbox has ended, `seconds` is the most it can take. `start` is in milliseconds. */
  sandboxes: { purpose: string; start: number; seconds: number; ended: boolean }[];
  /** Those that still have to be deleted. */
  snapshots: string[];
}

/** The host gave no snapshot. That is a result, unlike an error in what comes after it. */
export class SnapshotRefused extends Error {}

/**
 * What one host's trial came to, saved after every step. Starting again skips the parts that are
 * done and tries the others once more. It also counts the time of all sandboxes, and lets none
 * start that could go over the limit, because that limit is what keeps the trial free.
 */
export class Notebook {
  readonly notes: Notes;
  readonly #host: TrialHost;
  readonly #file: string;
  readonly #maxSeconds: number;

  private constructor(host: TrialHost, file: string, maxSeconds: number, notes: Notes) {
    this.notes = notes;
    this.#host = host;
    this.#file = file;
    this.#maxSeconds = maxSeconds;
  }

  static async open(host: TrialHost, file: string, maxSeconds: number): Promise<Notebook> {
    const text = await readFile(file, "utf8").catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    });
    const notes =
      text === undefined
        ? { host: host.name, parts: {}, sandboxes: [], snapshots: [] }
        : (JSON.parse(text) as Notes);
    return new Notebook(host, file, maxSeconds, notes);
  }

  /** Does a part unless it is done. One that fails is noted, and the trial goes on. */
  async part(name: string, work: () => Promise<unknown>): Promise<Part> {
    const before = this.notes.parts[name];
    if (before && "result" in before) return before;
    let part: Part;
    try {
      part = { result: await work() };
    } catch (error) {
      part = { error: removeSecrets(error instanceof Error ? error.message : String(error)) };
    }
    this.notes.parts[name] = part;
    await this.#save();
    return part;
  }

  /** Gives `work` a sandbox, and ends it afterwards in every case. */
  async withSandbox<T>(
    purpose: string,
    spec: TrialSpec,
    work: (sandbox: TrialSandbox, secondsToCreate: number) => Promise<T>,
  ): Promise<T & { seconds: number; countedCpuSeconds?: number }> {
    const used = this.secondsUsed();
    if (used + spec.seconds > this.#maxSeconds) {
      throw new Error(
        `Not started, because ${this.#host.name} could then go over the limit of ` +
          `${String(this.#maxSeconds / 3600)} sandbox hours. ${String(Math.round(used))} seconds are used.`,
      );
    }
    // Saved before the sandbox exists, so that a crash can only count too much.
    const entry = { purpose, start: Date.now(), seconds: spec.seconds, ended: false };
    this.notes.sandboxes.push(entry);
    await this.#save();

    const start = performance.now();
    // If this fails, a sandbox may still have been made. It counts in full until a clean-up.
    const sandbox = await this.#host.create(spec);
    const secondsToCreate = secondsSince(start);
    let result: T;
    let ended: { cpuSeconds?: number };
    try {
      result = await work(sandbox, secondsToCreate);
    } finally {
      ended = await sandbox.destroy();
      entry.seconds = secondsSince(start);
      entry.ended = true;
      await this.#save();
    }
    return {
      ...result,
      seconds: entry.seconds,
      ...(ended.cpuSeconds !== undefined && { countedCpuSeconds: ended.cpuSeconds }),
    };
  }

  async withSnapshot<T>(
    sandbox: TrialSandbox,
    kind: string,
    work: (id: string, secondsToTake: number) => Promise<T>,
  ): Promise<T> {
    const start = performance.now();
    const id = await sandbox.snapshot(kind).catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error);
      throw new SnapshotRefused(removeSecrets(reason), { cause: error });
    });
    const secondsToTake = secondsSince(start);
    this.notes.snapshots.push(id);
    await this.#save();
    try {
      return await work(id, secondsToTake);
    } finally {
      await this.#deleteSnapshot(id);
    }
  }

  secondsUsed(): number {
    return this.notes.sandboxes.reduce((sum, { seconds }) => sum + seconds, 0);
  }

  /** Removes what an earlier trial could not. */
  async cleanUp(): Promise<number> {
    const removed = await this.#host.cleanUp();
    // None is left, so each can only have run until now. One that was refused counts for little.
    for (const entry of this.notes.sandboxes.filter(({ ended }) => !ended)) {
      entry.seconds = Math.min(entry.seconds, Math.max(0, Date.now() - entry.start) / 1000);
      entry.ended = true;
    }
    await this.#save();
    const left = [...this.notes.snapshots];
    for (const id of left) await this.#deleteSnapshot(id);
    return removed + left.length;
  }

  /** The same, but the trial goes on when it fails. Returns whether it worked. */
  async tryCleanUp(say: (text: string) => void): Promise<boolean> {
    try {
      const count = await this.cleanUp();
      if (count > 0) say(`Removed ${String(count)} things that were left on ${this.#host.name}.`);
      return true;
    } catch (error) {
      const reason = removeSecrets(error instanceof Error ? error.message : String(error));
      say(
        `The clean-up on ${this.#host.name} failed, so sandboxes or snapshots may be left there. ` +
          `Starting this again tries it once more. ${reason}`,
      );
      return false;
    }
  }

  async #deleteSnapshot(id: string): Promise<void> {
    await this.#host.deleteSnapshot(id);
    this.notes.snapshots = this.notes.snapshots.filter((other) => other !== id);
    await this.#save();
  }

  async #save(): Promise<void> {
    await mkdir(dirname(this.#file), { recursive: true });
    await writeFile(`${this.#file}.new`, `${JSON.stringify(this.notes, null, 2)}\n`);
    await rename(`${this.#file}.new`, this.#file);
  }
}

/** To a tenth of a second. Anything finer depends on the network. */
export const secondsSince = (start: number): number =>
  Math.round((performance.now() - start) / 100) / 10;
