import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { RunSummary } from "@artisan/core";
import { listRuns, readUnfinishedWork } from "@artisan/db";
import type { RecordingRunner } from "@artisan/runner";
import type { Pool } from "pg";
import { z } from "zod";

import { searchForKeys, type KeySearch } from "./key-search.ts";
import { report, saveResult } from "./run-results.ts";

export interface EvidenceOptions {
  pool: Pool;
  runner: Pick<RecordingRunner, "recordingOf">;
  /** Where the files go. */
  folder: string;
  model: string;
  /** Where the web app is. */
  web: string;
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
  /** The last event that each run had when it was saved. */
  readonly #saved = new Map<string, number>();
  /** What went wrong last with each run, so that it is said only once. */
  readonly #problems = new Map<string, string>();

  constructor(options: EvidenceOptions) {
    this.#options = options;
  }

  /** Saves what came to rest since the last look, and then searches the sandboxes of agents. */
  async look(signal?: AbortSignal): Promise<void> {
    const { runs } = await listRuns(this.#options.pool, { limit: 50 });
    for (const run of runs.filter(isAtRest)) await this.#try(run, () => this.#save(run));
    for (const run of runs) {
      if (signal?.aborted) return;
      if (!isAtRest(run)) await this.#try(run, () => this.#search(run.id, signal));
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

  async #save({ id: runId, title }: RunSummary): Promise<void> {
    const { pool, runner, folder, model, web, say } = this.#options;
    const { rows } = await pool.query<{ seq: number }>(
      "select max(seq)::int as seq from event where run_id = $1",
      [runId],
    );
    const lastSeq = rows[0]?.seq ?? 0;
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

  /** Once for each agent, after Claude has answered it, and so after the real key was used. */
  async #search(runId: string, signal?: AbortSignal): Promise<void> {
    const { pool, say, search = searchForKeys } = this.#options;
    for (const { id, sandbox, taskId } of (await readUnfinishedWork(pool, runId)).attempts) {
      const key = `${runId}/${id}`;
      const tries = this.#tries.get(key) ?? 0;
      if (!sandbox || taskId === null || tries >= MAX_TRIES) continue;
      const { rowCount } = await pool.query(
        `select 1 from model_request
         where run_id = $1 and attempt_id = $2 and ended_at is not null limit 1`,
        [runId, id],
      );
      if (rowCount === 0) continue;
      const file = `${runId}.keys.json`;
      const all: Searches = (await this.#read(file, searchesSchema)) ?? [];
      const before = all.find(({ attemptId }) => attemptId === id);
      if (before?.isComplete) continue;

      const now = await search(sandbox.id, signal);
      // A key that was seen once stays in the evidence, also if it is gone by the next search.
      const found = [...new Set([...(before?.found ?? []), ...now.found])];
      const searched = { attemptId: id, ...now, found };
      await this.#write(file, [...all.filter((other) => other !== before), searched]);
      this.#tries.set(key, tries + 1);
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
    ? `None of the real keys is in ${where}. Searched ${String(megabytes)} MB, while its agent was at work.`
    : `Could not search all of ${where}. It may have ended meanwhile, or hold too much.`;
}
