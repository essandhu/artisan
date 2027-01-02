import { readFile, rename, writeFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";

import type { RunEvent, TokenCounts } from "@artisan/core";
import { readRun, readRunEvents } from "@artisan/db";
import {
  findPrivate,
  recordingSchema,
  type Recording,
  type RecordingRunner,
} from "@artisan/runner";
import type { Pool } from "pg";

export interface RunResult {
  name: string;
  status: string;
  /** Why the run paused, if it did. */
  why?: string;
  attempts: {
    outcome: string;
    requests: number;
    microUsd: number;
    tokens: TokenCounts;
  }[];
  /** What may be private in the recording, if there is one. */
  private: string[] | null;
}

/** From "Models and cost" in docs/design.md, for a task of 40 steps. */
const ESTIMATES: Record<string, number> = {
  "claude-haiku-5-5": 50_000,
  "claude-sonnet-5-6": 800_000,
};
const STEPS = 40;
export const dollars = (microUsd: number) => `$${(microUsd / 1_000_000).toFixed(4)}`;

export interface ToSave {
  pool: Pool;
  runner: Pick<RecordingRunner, "recordingOf">;
  runId: string;
  /** Of the file. */
  name: string;
  title: string;
  folder: string;
}

/** Saves the recording of a run, and sums the run up. */
export async function saveResult(of: ToSave): Promise<RunResult> {
  const { pool, runId, name } = of;
  const { status } = await readRun(pool, runId);
  const { recording, events } = await saveRecording(of);
  const paused = events.findLast((event) => event.type === "run.paused");
  return {
    ...{ name, status, attempts: await readCosts(pool, runId) },
    ...(paused && { why: `${paused.payload.reason}: ${paused.payload.explanation}` }),
    private: recording ? findPrivate(recording, [userInfo().username, homedir()]) : null,
  };
}

/** Writes what is known of each agent that has finished, which may be before its run ends. */
export async function saveRecording({ pool, runner, runId, name, title, folder }: ToSave) {
  const events = await readRunEvents(pool, runId);
  const now = runner.recordingOf(title, events);
  // There is none if no agent ever started, and why the run paused says more then.
  const recording = withEarlier(await readRecording(folder, name, runId), now, events);
  if (recording) {
    const path = join(folder, `${name}.json`);
    await writeFile(`${path}.new`, `${JSON.stringify(recording, null, 2)}\n`);
    await rename(`${path}.new`, path);
  }
  return { recording, events };
}

/**
 * What was recorded of this run before, if anything was. A file that is no recording, such as one
 * that a person has edited, is moved aside, because it must not cost the result of a paid run.
 */
async function readRecording(
  folder: string,
  name: string,
  runId: string,
): Promise<Recording | null> {
  const path = join(folder, `${name}.json`);
  const text = await readFile(path, "utf8").catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  });
  if (text === null) return null;
  try {
    const recording = recordingSchema.parse(JSON.parse(text));
    return recording.run[0]?.runId === runId ? recording : null;
  } catch {
    const aside = `${name}.unreadable-${String(Date.now())}.json`;
    await rename(path, join(folder, aside));
    console.error(`${name}.json was not a recording that can be read. It is now ${aside}.`);
    return null;
  }
}

/** The program knows only the agents that it heard itself, so a restart must not drop the others. */
function withEarlier(
  earlier: Recording | null,
  now: Recording | null,
  run: RunEvent[],
): Recording | null {
  if (!earlier) return now;
  const heard = now?.attempts ?? [];
  const isNew = ({ attemptId }: Recording["attempts"][number]) =>
    !heard.some((other) => other.attemptId === attemptId);
  return { ...earlier, ...now, run, attempts: [...earlier.attempts.filter(isNew), ...heard] };
}

async function readCosts(pool: Pool, runId: string): Promise<RunResult["attempts"]> {
  const { rows } = await pool.query<RunResult["attempts"][number]>(
    `select attempt.outcome, count(request.id)::int as requests,
       coalesce(sum(coalesce(micro_usd, max_micro_usd)), 0)::float8 as "microUsd",
       json_build_object(
         'input', coalesce(sum((request.tokens->>'input')::int), 0),
         'output', coalesce(sum((request.tokens->>'output')::int), 0),
         'cacheRead', coalesce(sum((request.tokens->>'cacheRead')::int), 0),
         'cacheWrite', coalesce(sum((request.tokens->>'cacheWrite')::int), 0)) as tokens
     from attempt
     left join model_request request
       on request.run_id = attempt.run_id and request.attempt_id = attempt.id
     where attempt.run_id = $1 and attempt.task_id is not null
     group by attempt.id, attempt.outcome, attempt.started_at order by attempt.started_at`,
    [runId],
  );
  return rows;
}

export function report(
  { name, status, why, attempts, private: found }: RunResult,
  model: string,
  say: (line: string) => void,
): void {
  say(`  Ended as ${status}${why === undefined ? "" : ` (${why})`}`);
  for (const { outcome, requests, microUsd, tokens } of attempts) {
    const estimate = ((ESTIMATES[model] ?? NaN) * requests) / STEPS;
    say(
      `  Agent: ${outcome}, ${dollars(microUsd)} for ${String(requests)} requests.` +
        (estimate >= 0 ? ` The design's estimate for as many is ${dollars(estimate)}.` : ""),
    );
    const counts = Object.entries(tokens).map(([kind, count]) => `${kind} ${String(count)}`);
    say(`  Tokens: ${counts.join(", ")}`);
  }
  if (!found) return;
  const isClean = found.length === 0;
  say(isClean ? `  Nothing private was found in ${name}.json.` : `  LOOK at ${name}.json first:`);
  for (const what of found) say(`    It has ${what}`);
}
