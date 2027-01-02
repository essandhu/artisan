import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { RunSummary } from "@artisan/core";
import { listRuns, readUnfinishedWork } from "@artisan/db";
import type { RecordingRunner } from "@artisan/runner";
import type { Pool } from "pg";
import { z } from "zod";

import { searchForKeys, type KeySearch } from "./key-search.ts";
import { report, saveRecording, saveResult } from "./run-results.ts";

export interface EvidenceOptions {
  pool: Pool;
  runner: Pick<RecordingRunner, "recordingOf">;
  /** Where the files go. */
  folder: string;
  model: string;
  /** Where the web app is. */
  web: string;
  /** When this program started. It does not know all keys that were used before. */
  since: Date;
  say: (line: string) => void;
  /** Tests change this. */
  search?: (sandboxId: string, signal?: AbortSignal) => Promise<KeySearch>;
}

const searchesSchema = z.array(
  z.strictObject({
    attemptId: z.string(),
    isComplete: z.boolean(),
    found: z.array(z.string()),
    megabytes: z.number(),
  }),
);
type Searches = z.infer<typeof searchesSchema>;
const savedSchema = z.looseObject({ lastSeq: z.number() });

/** A sandbox that cannot be searched to its end is not tried for ever. */
const MAX_TRIES = 3;

/** In these, nothing happens to a run until a person does something. */
const isAtRest = ({ status }: RunSummary) =>
  ["paused", "stopped", "pull_request_open"].includes(status);

/**
 * Keeps files about each run: what it came to, its recording, and whether a real key was in the
 * sandbox of an agent at work. The files say what is done, so a restart neither loses nor repeats
 * anything.
 */
export class Evidence {
  readonly #options: EvidenceOptions;
  /** By run and attempt. */
  readonly #tries = new Map<string, number>();
  /** By run. The last search to start, which the next one waits for. */
  readonly #searches = new Map<string, Promise<void>>();
  /** The last event that each run had when it was saved. */
  readonly #saved = new Map<string, number>();
  /** The last event that each run had when it was last looked at for agents that have finished. */
  readonly #recorded = new Map<string, number>();
  /** What went wrong last with each run, so that it is said only once. */
  readonly #problems = new Map<string, string>();

  constructor(options: EvidenceOptions) {
    this.#options = options;
  }

  /**
   * Saves what came to rest since the last look and the recordings of agents that have finished, and
   * then searches the sandboxes of those at work. Without the search if `signal` is aborted, which
   * is for the last look, because recordings are only in memory until then.
   */
  async look(signal?: AbortSignal): Promise<void> {
    const runs = await this.#allRuns();
    for (const run of runs.filter(isAtRest)) await this.#try(run, () => this.#save(run));
    const others = runs.filter((run) => !isAtRest(run));
    for (const run of others) await this.#try(run, () => this.#record(run, signal?.aborted));
    for (const run of others) {
      if (signal?.aborted) return;
      await this.#try(run, () => this.#search(run.id, signal));
    }
  }

  /**
   * Waits until a sandbox is searched to its end, or cannot be. An agent can be done long before
   * that. What goes wrong here must not keep a sandbox from ending.
   */
  async finishSearch(sandboxId: string, signal?: AbortSignal): Promise<void> {
    try {
      const { rows } = await this.#options.pool.query<{ runId: string }>(
        `select run_id as "runId" from event
         where type = 'sandbox.created' and payload->>'sandboxId' = $1`,
        [sandboxId],
      );
      const [run] = rows;
      for (let tries = 0; run && tries < MAX_TRIES && !signal?.aborted; tries++) {
        await this.#search(run.runId, signal);
      }
    } catch (error) {
      console.error(`Could not search the sandbox ${sandboxId} before it ended:`, error);
    }
  }

  /** Also old ones, because a person can resume a run at any time. */
  async #allRuns(): Promise<RunSummary[]> {
    const all: RunSummary[] = [];
    for (;;) {
      const before = all.at(-1)?.id;
      const { runs, hasMore } = await listRuns(this.#options.pool, {
        ...{ limit: 100, ...(before !== undefined && { before }) },
      });
      all.push(...runs);
      if (!hasMore) return all;
    }
  }

  /** One that fails does not hold up the others, and is tried again at the next look. */
  async #try({ id }: RunSummary, work: () => Promise<void>): Promise<void> {
    try {
      await work();
      this.#problems.delete(id);
    } catch (error) {
      const problem = String(error);
      if (this.#problems.get(id) !== problem) {
        console.error(`Could not keep the evidence of run ${id}, and will try again:`, error);
      }
      this.#problems.set(id, problem);
    }
  }

  async #lastSeqOf(runId: string): Promise<number> {
    const { rows } = await this.#options.pool.query<{ seq: number }>(
      "select max(seq)::int as seq from event where run_id = $1",
      [runId],
    );
    return rows[0]?.seq ?? 0;
  }

  /** After a restart, nobody hears an agent again that had finished. */
  async #record({ id: runId, title }: RunSummary, isLast = false): Promise<void> {
    const { pool, runner, folder } = this.#options;
    const lastSeq = await this.#lastSeqOf(runId);
    // An agent can have finished without an event that says so yet.
    if (!isLast && this.#recorded.get(runId) === lastSeq) return;
    await saveRecording({ pool, runner, runId, name: runId, title, folder });
    this.#recorded.set(runId, lastSeq);
  }

  async #save({ id: runId, title }: RunSummary): Promise<void> {
    const { pool, runner, folder, model, web, say } = this.#options;
    const lastSeq = await this.#lastSeqOf(runId);
    const file = `${runId}.result.json`;
    const saved = this.#saved.get(runId) ?? (await this.#read(file, savedSchema))?.lastSeq;
    if (saved !== lastSeq) {
      await this.#noteUnsearched(runId);
      const result = await saveResult({ pool, runner, runId, name: runId, title, folder });
      await this.#write(file, { title, lastSeq, ...result });
      say(`\n${title}: ${web}/runs/${runId}`);
      report(result, model, say);
    }
    this.#saved.set(runId, lastSeq);
  }

  /** One after the other, so that whoever waits for a search does not start the same one again. */
  #search(runId: string, signal?: AbortSignal): Promise<void> {
    const before = this.#searches.get(runId) ?? Promise.resolve();
    const now = before.then(() => this.#searchNext(runId, signal));
    this.#searches.set(
      runId,
      now.catch(() => undefined),
    );
    return now;
  }

  /** Once for each agent, after Claude has answered it, and so after the real key was used. */
  async #searchNext(runId: string, signal?: AbortSignal): Promise<void> {
    const { pool, since, say, search = searchForKeys } = this.#options;
    for (const { id, sandbox, taskId } of (await readUnfinishedWork(pool, runId)).attempts) {
      const key = `${runId}/${id}`;
      const tries = this.#tries.get(key) ?? 0;
      if (!sandbox || taskId === null || tries >= MAX_TRIES) continue;
      const { rows } = await pool.query<{ isEarlier: boolean }>(
        `select started_at < $3 as "isEarlier" from attempt
         where run_id = $1 and id = $2 and exists (
           select from model_request
           where run_id = $1 and attempt_id = $2 and ended_at is not null)`,
        [runId, id, since],
      );
      const [attempt] = rows;
      if (!attempt) continue;
      const file = `${runId}.keys.json`;
      const all: Searches = (await this.#read(file, searchesSchema)) ?? [];
      const before = all.find(({ attemptId }) => attemptId === id);
      if (before?.isComplete) continue;

      const now = await search(sandbox.id, signal);
      // A key that was seen once stays in the evidence, also if it is gone by the next search.
      const found = [...new Set([...(before?.found ?? []), ...now.found])];
      const isComplete = now.isComplete && !attempt.isEarlier;
      const searched = { attemptId: id, ...now, isComplete, found };
      await this.#write(file, [...all.filter((other) => other !== before), searched]);
      // Another search would not know more keys.
      this.#tries.set(key, now.isComplete ? MAX_TRIES : tries + 1);
      say(wordsFor(searched));
    }
  }

  /** An agent may end before its sandbox is searched, and must not be missing from what is kept. */
  async #noteUnsearched(runId: string): Promise<void> {
    const { rows } = await this.#options.pool.query<{ id: string }>(
      "select id from attempt where run_id = $1 and task_id is not null order by started_at",
      [runId],
    );
    const file = `${runId}.keys.json`;
    const all: Searches = (await this.#read(file, searchesSchema)) ?? [];
    const missing = rows
      .filter(({ id }) => !all.some(({ attemptId }) => attemptId === id))
      .map(({ id }) => ({ attemptId: id, isComplete: false, found: [], megabytes: 0 }));
    if (missing.length === 0) return;
    await this.#write(file, [...all, ...missing]);
    for (const search of missing) this.#options.say(wordsFor(search));
  }

  async #read<T>(name: string, shape: z.ZodType<T>): Promise<T | undefined> {
    const path = join(this.#options.folder, name);
    const text = await readFile(path, "utf8").catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    });
    return text === undefined ? undefined : shape.parse(JSON.parse(text));
  }

  /** In one step, so that a crash leaves no half of a file. */
  async #write(name: string, content: object): Promise<void> {
    const path = join(this.#options.folder, name);
    await writeFile(`${path}.new`, `${JSON.stringify(content, null, 2)}\n`);
    await rename(`${path}.new`, path);
  }
}

function wordsFor({ attemptId, isComplete, found, megabytes }: Searches[number]) {
  const where = `the sandbox of ${attemptId}`;
  if (found.length > 0) return `LOOK: a real key is in ${where}, in: ${found.join(", ")}`;
  return isComplete
    ? `None of the real keys is in ${where}. Searched ${String(megabytes)} MB before it ended.`
    : `Could not search all of ${where}. It may have ended meanwhile, hold too much, or be from before this program started, which does not know the tokens of that time.`;
}
