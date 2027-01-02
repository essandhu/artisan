import type { LookupResult, NewRunEvent, RunEventType } from "@artisan/core";
import { inTransaction, recordRunEvent, saveBrief } from "@artisan/db";
import { beforeEach, expect, it } from "vitest";

import { briefOf } from "../../../packages/core/test/brief-of.ts";
import { examples } from "../../../packages/core/test/examples.ts";
import { useDatabase } from "../../../packages/db/test/test-database.ts";
import { judge, whyNotStart } from "../dev/compare-runs.ts";

const database = useDatabase();
let runId = "";
let count = 0;
beforeEach(async () => {
  runId = `run-${String(++count)}`;
  // A lookup of another test would count for all after it.
  await database.pool.query("delete from model_request");
});

const record = (type: RunEventType, payload = {}) =>
  inTransaction(database.pool, (tx) =>
    recordRunEvent(tx, {
      ...{ ...examples[type], runId },
      payload: { ...examples[type].payload, ...payload },
    } as NewRunEvent),
  );

/** A run that looked something up, with what its agent was told and what the harness counted. */
async function endWith(
  result: LookupResult,
  counted: { microUsd: number; isKnown: boolean },
  paused: object = { reason: "run_limit" },
) {
  await record("run.created", { repoId: "repo-1" });
  await inTransaction(database.pool, (tx) => saveBrief(tx, runId, briefOf("Work")));
  for (const type of ["run.brief_ready", "run.approved", "task.created"] as const) {
    await record(type);
  }
  await record("attempt.started");
  await record("lookup.asked", { lookupId: "lookup-1", question: "How?" });
  await record("lookup.finished", { lookupId: "lookup-1", result });
  await database.pool.query(
    `insert into model_request
       (id, run_id, attempt_id, model, max_micro_usd, micro_usd, tokens, ended_at)
     select 'lookup-1', run_id, id, model, 150000, $2, $3, now() from attempt where run_id = $1`,
    [
      ...[runId, counted.microUsd],
      counted.isKnown ? { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } : null,
    ],
  );
  await record("attempt.finished", { outcome: "interrupted" });
  await record("run.paused", paused);
  return judge(database.pool, runId);
}
const MONEY = { totalMicroUsd: 1_000_000, limitMicroUsd: 400_000 };
const whyStop = () => whyNotStart(database.pool, MONEY);
const pages = [{ url: "https://docs.example.com/csv" }];
const answered = (microUsd: number): LookupResult => ({
  ...{ outcome: "answered", answer: "Doubled.", pages, microUsd },
});

it("goes on after a lookup that cost what was held for it", async () => {
  const { result, whyNot } = await endWith(answered(150_000), {
    ...{ microUsd: 150_000, isKnown: true },
  });
  expect(whyNot).toBeNull();
  expect(await whyStop()).toBeNull();
  expect(result?.lookups).toEqual([{ question: "How?", outcome: "answered", microUsd: 150_000 }]);
});

it("stops after a lookup whose cost is not known, and keeps what the run came to", async () => {
  const lost: LookupResult = {
    ...{ outcome: "failed", reason: "The reader took too long.", pages: [] },
    ...{ microUsd: 150_000, isEstimate: true },
  };
  const { result } = await endWith(lost, { microUsd: 150_000, isKnown: false });
  expect(await whyStop()).toContain("its cost is not known");
  expect(result?.hasPassed).toBe(false);
  expect(result?.why).toContain("run_limit");
});

it("does not count a run with a lookup that never reached the web", async () => {
  const reason = "Web search may be off in the Claude Console.";
  const refused: LookupResult = { outcome: "failed", reason, pages: [], microUsd: 0 };
  const { result, whyNot } = await endWith(refused, { microUsd: 0, isKnown: false });
  expect(result).toBeNull();
  expect(whyNot).toContain(reason);
});

it("does not count a run that met a fault", async () => {
  const ended = await endWith(
    answered(1),
    { microUsd: 1, isKnown: true },
    { reason: "internal_error" },
  );
  expect(ended.result).toBeNull();
  expect(ended.whyNot).toContain("did not get to its end");
});

it("counts a run that reached its own limit together with that of all runs", async () => {
  const { payload } = examples["run.approved"] as { payload: { limits: { microUsd: number } } };
  const pausedWith = async (left: number, neededMicroUsd: number) => {
    runId = `run-${String(++count)}`;
    await database.pool.query("delete from model_request");
    const usedMicroUsd = payload.limits.microUsd - left;
    const paused = { reason: "month_limit", usedMicroUsd, neededMicroUsd };
    return endWith(answered(1), { microUsd: 1, isKnown: true }, paused);
  };
  expect((await pausedWith(10_000, 10_001)).result?.why).toContain("month_limit");
  // It had enough left itself, so only the limit of all runs was in the way.
  expect((await pausedWith(10_000, 10_000)).whyNot).toContain("did not get to its end");
});

it("starts another run only if its whole limit is left", async () => {
  await endWith(answered(100_000), { microUsd: 100_000, isKnown: true });
  const at = (totalMicroUsd: number) => whyNotStart(database.pool, { ...MONEY, totalMicroUsd });
  expect(await at(500_000)).toBeNull();
  expect(await at(499_999)).toContain("another run needs $0.4000");
});
