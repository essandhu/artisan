import { randomInt } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { LOOKUP_COST, type RunEvent, type WebReader } from "@artisan/core";
import { migrate, readRunEvents } from "@artisan/db";
import { Pool } from "pg";
import { z } from "zod";

import { beTheOnlyOne } from "./only-one.ts";
import { dollars } from "./run-results.ts";
import { tryAgent, type Trial, type TrialOptions } from "./try-agent-runs.ts";

/** What one run came to. */
const measuredSchema = z.strictObject({
  /** Whether its work was good enough for a pull request. */
  hasPassed: z.boolean(),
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
});
type Measured = z.infer<typeof measuredSchema>;

const comparisonSchema = z.strictObject({
  /** The code that every run starts from, also if the repo's main branch changes. */
  commit: z.string(),
  /** As they were at first, so that every run gets the same. */
  issues: z.array(z.strictObject({ number: z.number(), title: z.string(), text: z.string() })),
  /** In the order in which they are done. */
  runs: z.array(
    z.strictObject({
      /** Does not say whether the agent could look things up, for whoever judges its changes. */
      name: z.string(),
      issue: z.number(),
      hasLookup: z.boolean(),
      /** Of its last try, so that one that ended just before a crash is not paid for twice. */
      runId: z.string().nullable(),
      result: measuredSchema.nullable(),
    }),
  ),
});
export type Comparison = z.infer<typeof comparisonSchema>;

export interface CompareOptions extends Omit<
  TrialOptions,
  "before" | "after" | "guard" | "folder" | "commit"
> {
  folder: string;
  /** Asked for only once, and then kept. */
  readStart: () => Promise<Pick<Comparison, "commit" | "issues">>;
  /** Where the agents that can look things up may ask about. */
  lookupSites: string[];
  /** Of each run. */
  limitMicroUsd: number;
}

const FILE = "comparison.json";
const LETTERS = ["a", "b", "c", "d"];

/**
 * Does each issue twice with lookup and twice without, and keeps what each run came to. Goes on
 * where it was stopped, and does no run again that has a result. Says why if it ends before all runs
 * are done, and returns what there is.
 */
export async function compare(options: CompareOptions): Promise<Comparison> {
  const taken = new AbortController();
  // A second program would stop the run of the first, and both would write the same file.
  const only = await beTheOnlyOne(options.databaseUrl, () => {
    options.say("\nAnother program has taken over this database, so this one stops.");
    taken.abort();
  });
  const signals = [taken.signal, ...(options.signal ? [options.signal] : [])];
  const pool = new Pool({ connectionString: options.databaseUrl });
  try {
    await migrate(pool);
    const comparison = await doRuns(pool, { ...options, signal: AbortSignal.any(signals) });
    const spent = `${dollars(await spentInAll(pool))} of ${dollars(options.totalMicroUsd)}`;
    options.say(`\nAll of this has cost ${spent} by now, with lookups and runs that do not count.`);
    return comparison;
  } finally {
    await pool.end();
    await only.end();
  }
}

async function doRuns(pool: Pool, options: CompareOptions): Promise<Comparison> {
  const { folder, readStart, lookupSites, limitMicroUsd, say, ...more } = options;
  await mkdir(folder, { recursive: true });
  const path = join(folder, FILE);
  const save = async (content: Comparison) => {
    // In one step, so that a crash does not lose what was paid for.
    await writeFile(`${path}.new`, `${JSON.stringify(content, null, 2)}\n`);
    await rename(`${path}.new`, path);
  };
  const comparison = (await read(path)) ?? plan(await readStart());
  for (const run of comparison.runs) {
    if (run.runId !== null) run.result ??= (await judge(pool, run.runId)).result;
  }
  await save(comparison);

  const trials = comparison.runs.flatMap(({ name, issue, hasLookup, result }): Trial[] => {
    const text = comparison.issues.find(({ number }) => number === issue);
    if (result || !text) return [];
    return [{ name, issue: text, limitMicroUsd, lookupSites: hasLookup ? lookupSites : [] }];
  });
  if (trials.length === 0) return comparison;
  say(`${String(trials.length)} of ${String(comparison.runs.length)} runs are left to do.`);

  const money = { totalMicroUsd: options.totalMicroUsd, limitMicroUsd };
  const whyNone = await whyNotStart(pool, money);
  if (whyNone !== null) {
    say(`\n${whyNone} No more runs start.`);
    return comparison;
  }
  const change = async (name: string, to: Partial<Comparison["runs"][number]>) => {
    Object.assign(comparison.runs.find((run) => run.name === name) ?? {}, to);
    await save(comparison);
  };
  await tryAgent(trials, {
    ...{ ...more, folder, say, commit: comparison.commit },
    before: async (name, runId) => {
      // A try that did not count may have left these, and this one may not write all of them.
      for (const kind of ["diff", "json"])
        await rm(join(folder, `${name}.${kind}`), { force: true });
      await change(name, { runId });
    },
    after: async (name, runId) => {
      const { result, whyNot } = await judge(pool, runId);
      await change(name, { result });
      const whyStop = whyNot ?? (await whyNotStart(pool, money));
      if (whyStop !== null) say(`\n${name} has ended. ${whyStop} Stopping here.`);
      return whyStop === null;
    },
    guard: (reader) => ({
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
export function plan({ commit, issues }: Pick<Comparison, "commit" | "issues">): Comparison {
  const letters = new Map(issues.map(({ number }) => [number, shuffled(LETTERS)]));
  const runs = [0, 1].flatMap((round) =>
    issues.flatMap(({ number }, i) =>
      [0, 1].map((turn) => ({
        name: `issue-${String(number)}-${letters.get(number)?.pop() ?? ""}`,
        ...{ issue: number, hasLookup: (round + i + turn) % 2 === 0, runId: null, result: null },
      })),
    ),
  );
  return { commit, issues, runs };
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

async function spentInAll(pool: Pool): Promise<number> {
  const { rows } = await pool.query<{ spent: number }>(
    "select coalesce(sum(coalesce(micro_usd, max_micro_usd)), 0)::float8 as spent from model_request",
  );
  return rows[0]?.spent ?? 0;
}

/**
 * Why no other run may start, if none may. Each needs its whole limit, because with less left its
 * agent could be refused a lookup that others were allowed.
 */
export async function whyNotStart(
  pool: Pool,
  { totalMicroUsd, limitMicroUsd }: Pick<CompareOptions, "totalMicroUsd" | "limitMicroUsd">,
): Promise<string | null> {
  if (await hadRunawayLookup(pool, true)) return RUNAWAY;
  const left = totalMicroUsd - (await spentInAll(pool));
  if (left >= limitMicroUsd) return null;
  return `Of the ${dollars(totalMicroUsd)} for all runs, ${dollars(Math.max(0, left))} is left, and another run needs ${dollars(limitMicroUsd)}.`;
}

/** What a run that has ended came to, or why it does not count. */
export async function judge(
  pool: Pool,
  runId: string,
): Promise<{ result: Measured; whyNot: null } | { result: null; whyNot: string }> {
  const events = await readRunEvents(pool, runId);
  if (!isAnswer(events)) {
    return { result: null, whyNot: "It did not get to its end, so it does not count." };
  }
  const broken = events.flatMap(({ type, payload }) =>
    type === "lookup.finished" &&
    payload.result.outcome === "failed" &&
    payload.result.microUsd === 0
      ? [payload.result.reason]
      : [],
  )[0];
  // Its agent could not look things up after all, so it would pass for one that could. After a lookup
  // that cost too much, that is on purpose, and no other run is done anyway.
  if (broken !== undefined && !(await hadRunawayLookup(pool))) {
    return { result: null, whyNot: `A lookup did not work, so it does not count. ${broken}` };
  }
  return { result: await measure(pool, runId, events), whyNot: null };
}

/**
 * Whether the run shows what an agent can do. One that was stopped, or that met a fault or the limit
 * of all runs together while its own had room, does not.
 */
export function isAnswer(events: RunEvent[]): boolean {
  const last = events.findLast(({ type }) =>
    ["run.paused", "run.stopped", "run.pull_request_opened"].includes(type),
  );
  if (last?.type === "run.pull_request_opened") return true;
  if (last?.type !== "run.paused") return false;
  const { reason, usedMicroUsd = 0, neededMicroUsd = 0 } = last.payload;
  if (reason !== "month_limit") {
    return ["run_limit", "check_keeps_failing", "no_progress", "question"].includes(reason);
  }
  // The pause names only this limit, also when the run's own had no room either.
  const approved = events.findLast((event) => event.type === "run.approved");
  const limit = approved?.payload.limits.microUsd ?? Infinity;
  return usedMicroUsd + neededMicroUsd > limit;
}

async function measure(pool: Pool, runId: string, events: RunEvent[]): Promise<Measured> {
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
  const end = events.findLast(
    ({ type }) => type === "run.paused" || type === "run.pull_request_opened",
  );
  const why =
    end?.type === "run.paused" ? `${end.payload.reason}: ${end.payload.explanation}` : null;
  return {
    ...{ hasPassed: why === null, why, check: check?.payload.result ?? null },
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
      const passed = results.filter(({ hasPassed }) => hasPassed).length;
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
      const answered = lookups.filter(({ outcome }) => outcome === "answered").length;
      const asked = `${String(lookups.length)} lookups for ${dollars(lookedUp)} in all, of which ${String(answered)} were answered`;
      return `${label}${[...parts, ...(hasLookup ? [asked] : [])].join(", ")}`;
    }),
  ]);
}
