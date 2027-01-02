import { randomInt } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { LOOKUP_COST, type RunEvent, type WebReader } from "@artisan/core";
import { readRunEvents } from "@artisan/db";
import type { Pool } from "pg";
import { z } from "zod";

import { dollars } from "./run-results.ts";
import { tryAgent, type EndedTrial, type Trial, type TrialOptions } from "./try-agent-runs.ts";

/** What one run came to. */
const measuredSchema = z.strictObject({
  status: z.string(),
  /** Why the run paused, if it did. */
  why: z.string().nullable(),
  /** What the harness's own last check said. */
  check: z.enum(["passed", "failed", "could_not_run"]).nullable(),
  /** Of the agents themselves, without lookups. */
  agentMicroUsd: z.number(),
  requests: z.number(),
  /** How long agents were at work, which includes waiting for answers. */
  workedMs: z.number(),
  lookups: z.array(
    z.strictObject({ question: z.string(), outcome: z.string(), microUsd: z.number() }),
  ),
  base: z.string().nullable(),
});
type Measured = z.infer<typeof measuredSchema>;

const comparisonSchema = z.strictObject({
  /** As they were at first, so that every run gets the same. */
  issues: z.array(z.strictObject({ number: z.number(), title: z.string(), text: z.string() })),
  /** In the order in which they are done. */
  runs: z.array(
    z.strictObject({
      /** Does not say whether the agent could look things up, for whoever judges its changes. */
      name: z.string(),
      issue: z.number(),
      hasLookup: z.boolean(),
      result: measuredSchema.nullable(),
    }),
  ),
});
export type Comparison = z.infer<typeof comparisonSchema>;

export interface CompareOptions extends Omit<
  TrialOptions,
  "before" | "after" | "guard" | "folder"
> {
  folder: string;
  /** Asked for only once. */
  readIssues: () => Promise<Comparison["issues"]>;
  /** Where the agents that can look things up may ask about. */
  lookupSites: string[];
  /** Of each run. */
  limitMicroUsd: number;
}

const FILE = "comparison.json";
const LETTERS = ["a", "b", "c", "d"];

/**
 * Does each issue twice with lookup and twice without, and keeps what each run came to. Goes on
 * where it was stopped, and does no run again that has a result.
 */
export async function compare(options: CompareOptions): Promise<Comparison> {
  const { folder, readIssues, lookupSites, limitMicroUsd, say, ...more } = options;
  await mkdir(folder, { recursive: true });
  const path = join(folder, FILE);
  const save = async (content: Comparison) => {
    // In one step, so that a crash does not lose what was paid for.
    await writeFile(`${path}.new`, `${JSON.stringify(content, null, 2)}\n`);
    await rename(`${path}.new`, path);
  };
  const comparison = (await read(path)) ?? plan(await readIssues());
  await save(comparison);

  const trials = comparison.runs.flatMap(({ name, issue, hasLookup, result }): Trial[] => {
    const text = comparison.issues.find(({ number }) => number === issue);
    if (result || !text) return [];
    return [{ name, issue: text, limitMicroUsd, lookupSites: hasLookup ? lookupSites : [] }];
  });
  if (trials.length === 0) return comparison;
  say(`${String(trials.length)} of ${String(comparison.runs.length)} runs are left to do.`);

  const after = async (ended: EndedTrial): Promise<boolean> => {
    const run = comparison.runs.find(({ name }) => name === ended.name);
    const events = await readRunEvents(ended.pool, ended.runId);
    if (!run || !isAnswer(events)) {
      say(`\n${ended.name} did not get to its end, so it does not count. Stopping here.`);
      return false;
    }
    run.result = await measure(ended, events);
    await save(comparison);
    const why = (await hadRunawayLookup(ended.pool)) ? RUNAWAY : whyNotComparable(comparison);
    if (why !== null) say(`\n${why} Stopping here.`);
    return why === null;
  };
  await tryAgent(trials, {
    ...{ ...more, folder, say, after },
    before: async (pool) => {
      if (await hadRunawayLookup(pool, true)) throw new Error(RUNAWAY);
    },
    guard: (reader, pool) => ({
      ...{ model: reader.model, maxMicroUsd: reader.maxMicroUsd },
      read: async (...asked: Parameters<WebReader["read"]>) =>
        (await hadRunawayLookup(pool))
          ? {
              ...{ outcome: "failed", reason: "Nothing more can be looked up. Go on without." },
              ...{ pages: [], cost: { microUsd: 0 } },
            }
          : reader.read(...asked),
    }),
  });
  return comparison;
}

async function read(path: string): Promise<Comparison | null> {
  const text = await readFile(path, "utf8").catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  });
  return text === null ? null : comparisonSchema.parse(JSON.parse(text));
}

/** With and without take turns, and so does which comes first, so that time favors neither. */
export function plan(issues: Comparison["issues"]): Comparison {
  const letters = new Map(issues.map(({ number }) => [number, shuffled(LETTERS)]));
  const runs = [0, 1].flatMap((round) =>
    issues.flatMap(({ number }, i) =>
      [0, 1].map((turn) => ({
        name: `issue-${String(number)}-${letters.get(number)?.pop() ?? ""}`,
        ...{ issue: number, hasLookup: (round + i + turn) % 2 === 0, result: null },
      })),
    ),
  );
  return { issues, runs };
}

function shuffled<T>(items: T[]): T[] {
  const left = [...items];
  return items.flatMap(() => left.splice(randomInt(left.length), 1));
}

const RUNAWAY = `A lookup cost more than the ${dollars(LOOKUP_COST.held)} that is held for one, or its cost is not known. What was agreed is that nothing more is spent after that.`;

/** `isStarting` also counts one that a program before this left open, and whose cost nobody knows. */
async function hadRunawayLookup(pool: Pool, isStarting = false): Promise<boolean> {
  const { rowCount } = await pool.query(
    `select 1 from model_request
     where starts_with(id, 'lookup-') and case when ended_at is null then $2
       else micro_usd > $1 or (tokens is null and micro_usd > 0) end limit 1`,
    [LOOKUP_COST.held, isStarting],
  );
  return rowCount !== 0;
}

/**
 * Whether the run shows what an agent can do. One that was stopped, or that met a fault or the limit
 * of all runs together, does not.
 */
export function isAnswer(events: RunEvent[]): boolean {
  const last = events.findLast(({ type }) =>
    ["run.paused", "run.stopped", "run.pull_request_opened"].includes(type),
  );
  if (last?.type === "run.pull_request_opened") return true;
  return (
    last?.type === "run.paused" &&
    ["run_limit", "check_keeps_failing", "no_progress", "question"].includes(last.payload.reason)
  );
}

/** All runs have to start from the same code. */
export function whyNotComparable({ runs }: Comparison): string | null {
  const bases = new Set(runs.flatMap(({ result }) => result?.base ?? []));
  return bases.size > 1 ? "The repo's main branch has changed since the first run." : null;
}

async function measure(
  { runId, result, base, pool }: EndedTrial,
  events: RunEvent[],
): Promise<Measured> {
  const { rows } = await pool.query<{ agentMicroUsd: number; requests: number }>(
    `select coalesce(sum(coalesce(request.micro_usd, request.max_micro_usd)), 0)::float8 as "agentMicroUsd",
       count(*)::int as requests
     from model_request request
     join attempt on attempt.run_id = request.run_id and attempt.id = request.attempt_id
     where request.run_id = $1 and attempt.task_id is not null
       and not starts_with(request.id, 'lookup-')`,
    [runId],
  );
  const questions = new Map(
    events.flatMap((event) =>
      event.type === "lookup.asked" ? [[event.payload.lookupId, event.payload.question]] : [],
    ),
  );
  const check = events.findLast((event) => event.type === "check.finished");
  return {
    ...{ status: result.status, why: result.why ?? null, check: check?.payload.result ?? null },
    ...(rows[0] ?? { agentMicroUsd: 0, requests: 0 }),
    workedMs: events.reduce(
      (sum, event) => sum + (event.type === "attempt.finished" ? (event.payload.workedMs ?? 0) : 0),
      0,
    ),
    lookups: events.flatMap((event) => {
      if (event.type !== "lookup.finished") return [];
      const { lookupId, result: found } = event.payload;
      const microUsd = "microUsd" in found ? found.microUsd : 0;
      return [{ question: questions.get(lookupId) ?? "", ...{ outcome: found.outcome, microUsd } }];
    }),
    base,
  };
}

/** One line for each issue with lookup, and one without. */
export function summarize({ issues, runs }: Comparison): string[] {
  return issues.flatMap(({ number, title }) => [
    `\n${String(number)}. ${title}`,
    ...[true, false].map((hasLookup) => {
      const results = runs.flatMap((run) =>
        run.issue === number && run.hasLookup === hasLookup && run.result ? [run.result] : [],
      );
      const label = hasLookup ? "  With lookup:    " : "  Without lookup: ";
      if (results.length === 0) return `${label}no result yet`;
      const passed = results.filter(({ status }) => status === "pull_request_open").length;
      const lookups = results.flatMap((result) => result.lookups);
      const lookedUp = lookups.reduce((sum, { microUsd }) => sum + microUsd, 0);
      const mean = (of: (result: Measured) => number) =>
        results.reduce((sum, result) => sum + of(result), 0) / results.length;
      const parts = [
        `${String(passed)} of ${String(results.length)} passed`,
        `${dollars(mean(({ agentMicroUsd }) => agentMicroUsd))} for the agent`,
        `${(mean(({ workedMs }) => workedMs) / 60_000).toFixed(1)} minutes`,
        `${mean(({ requests }) => requests).toFixed(1)} requests`,
      ];
      const asked = `${String(lookups.length)} lookups for ${dollars(lookedUp)} in all`;
      return `${label}${[...parts, ...(hasLookup ? [asked] : [])].join(", ")}`;
    }),
  ]);
}
