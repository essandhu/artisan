import {
  inTransaction,
  modelLedger,
  moneyLeft,
  readAttemptSpending,
  readModelUse,
  readMonthBudget,
  readRunBudget,
  setMonthLimit,
} from "@artisan/db";
import pg from "pg";
import { expect, it, vi } from "vitest";

import { useDatabase } from "./test-database.ts";

const { pool, url } = useDatabase();

const addRun = (id: string) =>
  pool.query(
    `insert into run (id, repo_id, status, limit_micro_usd, limit_minutes, limit_sandboxes,
       last_seq, created_at, updated_at)
     values ($1, 'repo-1', 'running', 1000, 60, 3, 1, now(), now())`,
    [id],
  );
const addAttempt = (
  runId: string,
  id: string,
  {
    reserved,
    spent,
    start,
    minutes,
  }: Record<"reserved" | "spent", number> & {
    start: string;
    minutes?: number;
  },
) =>
  pool.query(
    `insert into attempt (run_id, id, role, model, reserved_micro_usd, spent_micro_usd,
       limit_minutes, started_at, finished_at, outcome)
     select $1, $2, 'implementer', 'fake', $3, $4, 60, at,
       at + make_interval(mins => $5), case when $5::int is null then null else 'completed' end
     from (select (${start})::timestamptz as at) t`,
    [runId, id, reserved, spent, minutes ?? null],
  );

it("counts what attempts spent, and holds what unfinished ones may still spend", async () => {
  await addRun("a");
  await addRun("b");
  const start = "clock_timestamp()";
  await addAttempt("a", "finished", { reserved: 600, spent: 100, start, minutes: 5 });
  await addAttempt("a", "going", { reserved: 300, spent: 50, start });
  await addAttempt("b", "over", { reserved: 100, spent: 130, start });

  const a = await readRunBudget(pool, "a");
  expect(a).toMatchObject({ limitMicroUsd: 1000, spentMicroUsd: 150, heldMicroUsd: 250 });
  expect(moneyLeft(a)).toBe(600);
  expect(a.workedMs).toBeGreaterThanOrEqual(5 * 60_000);
  expect(a.workedMs).toBeLessThan(6 * 60_000);
  expect(await readMonthBudget(pool)).toEqual({
    limitMicroUsd: 20_000_000,
    spentMicroUsd: 280,
    heldMicroUsd: 250,
  });
});

it("counts an attempt in the month it started, in UTC", async () => {
  const before = await readMonthBudget(pool);
  await addRun("months");
  const month = "date_trunc('month', clock_timestamp(), 'UTC')";
  const attempt = { reserved: 0, spent: 7, minutes: 1 };
  await addAttempt("months", "last", { ...attempt, start: `${month} - interval '1 second'` });
  expect(await readMonthBudget(pool)).toEqual(before);
  await addAttempt("months", "this", { ...attempt, start: month });
  expect((await readMonthBudget(pool)).spentMicroUsd).toBe(before.spentMicroUsd + 7);
});

it("counts what was measured, even when an agent reports nothing or too little", async () => {
  await addRun("measured");
  const start = "clock_timestamp()";
  await addAttempt("measured", "silent", { reserved: 600, spent: 0, start });
  await addAttempt("measured", "going", { reserved: 300, spent: 20, start });
  const ledger = modelLedger(pool);
  const ask = async (attemptId: string, id: string, maxMicroUsd: number) => {
    const chargedTo = { runId: "measured", attemptId };
    return ledger.start({ id, chargedTo, model: "fake", maxMicroUsd });
  };
  const before = await readMonthBudget(pool);
  await ask("silent", "one", 500);
  const tokens = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 };
  await ledger.end("one", { microUsd: 70, tokens });
  await ask("silent", "cut-off", 90);
  await ledger.end("cut-off", { microUsd: 80 });
  await ask("going", "two", 100);
  await ledger.end("two", { microUsd: 50, tokens });

  expect(await readModelUse(pool, "measured", "silent")).toEqual({
    ...{ isMeasured: true, spentMicroUsd: 150, heldMicroUsd: 0, tokens },
  });
  // Its harness was killed, so nobody will ever say what it cost.
  await ask("silent", "never-ends", 40);
  await pool.query(
    `update attempt set finished_at = now(), outcome = 'completed'
     where run_id = 'measured' and id = 'silent'`,
  );
  const run = await readRunBudget(pool, "measured");
  expect(run).toMatchObject({ spentMicroUsd: 150 + 50, heldMicroUsd: 250 + 40 });
  expect((await readMonthBudget(pool)).spentMicroUsd).toBe(before.spentMicroUsd + 150 + 50 - 20);

  expect(await readModelUse(pool, "measured", "silent")).toMatchObject({ heldMicroUsd: 40 });
  // What an attempt under way has reserved covers its requests.
  await ask("going", "covered", 200);
  expect((await readRunBudget(pool, "measured")).heldMicroUsd).toBe(250 + 40);

  await expect(ledger.end("one", { microUsd: 0 })).rejects.toThrow("no unfinished request");
  await expect(ask("unknown", "three", 1)).rejects.toThrow("no attempt unknown");
});

it("allows a request only if the most it could cost fits in its attempt's limit", async () => {
  await addRun("limited");
  await addAttempt("limited", "one", { reserved: 1000, spent: 0, start: "clock_timestamp()" });
  const ledger = modelLedger(pool);
  const chargedTo = { runId: "limited", attemptId: "one" };
  const ask = (id: string, maxMicroUsd: number, model = "fake") =>
    ledger.start({ id, chargedTo, model, maxMicroUsd });
  const refused = (reason: string, leftMicroUsd: number) => ({
    ...{ isAllowed: false, reason, leftMicroUsd },
  });

  expect(await ask("other", 1, "claude-fable-5-2")).toEqual(refused("other_model", 1000));
  expect(await ask("huge", 1001)).toEqual(refused("over_limit", 1000));
  // However many ask at once, only as many go out as the limit can pay for.
  const answers = await Promise.all(
    Array.from({ length: 10 }, (_, i) => ask(`at-once-${String(i)}`, 300)),
  );
  expect(answers.filter(({ isAllowed }) => isAllowed)).toHaveLength(3);
  expect(answers.find(({ isAllowed }) => !isAllowed)).toEqual(refused("wait", 1000));
  expect(await readModelUse(pool, "limited", "one")).toMatchObject({ heldMicroUsd: 900 });
  expect(await readAttemptSpending(pool, "limited", "one")).toMatchObject({ isAtLimit: false });

  const { rows } = await pool.query<{ id: string }>(
    "select id from model_request where run_id = 'limited'",
  );
  for (const { id } of rows) await ledger.end(id, { microUsd: 100 });
  expect(await ask("fits", 700)).toEqual({ isAllowed: true });
  await ledger.end("fits", { microUsd: 600 });
  expect(await ask("too-much", 101)).toEqual(refused("over_limit", 100));
  expect(await readAttemptSpending(pool, "limited", "one")).toMatchObject({ isAtLimit: false });
  // What a killed harness left unfinished never ends, so waiting for it would not help.
  await ask("never-ends-2", 60);
  expect(await ask("after", 50)).toEqual(refused("wait", 100));
  const restarted = modelLedger(pool);
  expect(await restarted.start({ id: "after", chargedTo, model: "fake", maxMicroUsd: 50 })).toEqual(
    refused("over_limit", 40),
  );
  await ledger.end("never-ends-2", { microUsd: 0 });

  await ledger.refuse({ chargedTo, maxMicroUsd: 101 });
  await ledger.refuse({ chargedTo, maxMicroUsd: 999 });
  expect(await readAttemptSpending(pool, "limited", "one")).toMatchObject({
    ...{ isAtLimit: true, spentMicroUsd: 900, refusedMicroUsd: 101, recordedMicroUsd: 0 },
  });

  await pool.query(
    "update attempt set finished_at = now(), outcome = 'completed' where run_id = 'limited'",
  );
  expect(await ask("late", 1)).toEqual(refused("ended", 100));
});

it("can start a request while the control plane records something about the same run", async () => {
  await addRun("shared");
  await addAttempt("shared", "one", { reserved: 1000, spent: 0, start: "clock_timestamp()" });
  const chargedTo = { runId: "shared", attemptId: "one" };
  const starting = await inTransaction(pool, async (tx) => {
    // The order of every change to a run: the run first, and then its attempt.
    await tx.query("select 1 from run where id = 'shared' for update");
    const started = modelLedger(pool).start({ id: "s", chargedTo, model: "fake", maxMicroUsd: 1 });
    await untilOneWaits();
    await tx.query("update attempt set spent_micro_usd = 5 where run_id = 'shared'");
    return { started };
  });
  expect(await starting.started).toEqual({ isAllowed: true });
});

it("lets the control plane change a run while a program floods the model with requests", async () => {
  await addRun("flooded");
  await addAttempt("flooded", "one", { reserved: 1000, spent: 0, start: "clock_timestamp()" });
  const chargedTo = { runId: "flooded", attemptId: "one" };
  const flood = new pg.Pool({ connectionString: url, max: 16 });
  const ledger = modelLedger(flood);
  const until = performance.now() + 2000;
  const flooding = Array.from({ length: 16 }, async () => {
    while (performance.now() < until) {
      await ledger.start({ id: "flood", chargedTo, model: "other", maxMicroUsd: 1 });
    }
  });
  let longest = 0;
  while (performance.now() < until) {
    const begunAt = performance.now();
    await inTransaction(pool, (tx) =>
      tx.query("select 1 from run where id = 'flooded' for update"),
    );
    longest = Math.max(longest, performance.now() - begunAt);
  }
  await Promise.all(flooding);
  await flood.end();
  expect(longest).toBeLessThan(1000);
});

it("lets a request wait for one whose cost is just being saved", async () => {
  await addRun("ending");
  await addAttempt("ending", "one", { reserved: 1000, spent: 0, start: "clock_timestamp()" });
  const chargedTo = { runId: "ending", attemptId: "one" };
  const ledger = modelLedger(pool);
  const ask = (id: string, maxMicroUsd: number) =>
    ledger.start({ id, chargedTo, model: "fake", maxMicroUsd });
  await ask("ending-1", 600);
  const { ended } = await inTransaction(pool, async (tx) => {
    await tx.query("select 1 from model_request where id = 'ending-1' for update");
    const ended = ledger.end("ending-1", { microUsd: 50 });
    await untilOneWaits();
    expect(await ask("ending-2", 500)).toMatchObject({ reason: "wait", leftMicroUsd: 1000 });
    return { ended };
  });
  await ended;
  expect(await ask("ending-2", 500)).toEqual({ isAllowed: true });
  await ledger.end("ending-2", { microUsd: 0 });
});

/** Waits until a query in this database is held up by a lock. */
const untilOneWaits = () =>
  vi.waitFor(async () => {
    const { rowCount } = await pool.query(
      `select 1 from pg_stat_activity
       where datname = current_database() and wait_event_type = 'Lock'`,
    );
    expect(rowCount).toBe(1);
  });

it("uses the newest monthly limit and keeps the old ones", async () => {
  await inTransaction(pool, (tx) => setMonthLimit(tx, 5_000_000, "erick"));
  expect((await readMonthBudget(pool)).limitMicroUsd).toBe(5_000_000);
  const { rows } = await pool.query("select micro_usd, set_by from month_limit order by id");
  expect(rows).toEqual([
    { micro_usd: "20000000", set_by: "default" },
    { micro_usd: "5000000", set_by: "erick" },
  ]);
  await expect(pool.query("delete from month_limit")).rejects.toThrow("append-only");
});
