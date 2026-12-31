import {
  inTransaction,
  modelLedger,
  moneyLeft,
  readModelUse,
  readMonthBudget,
  readRunBudget,
  setMonthLimit,
} from "@artisan/db";
import { expect, it } from "vitest";

import { useDatabase } from "./test-database.ts";

const { pool } = useDatabase();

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
  await addAttempt("measured", "silent", { reserved: 600, spent: 0, start, minutes: 1 });
  await addAttempt("measured", "going", { reserved: 300, spent: 20, start });
  const ledger = modelLedger(pool);
  const ask = async (attemptId: string, id: string, maxMicroUsd: number) => {
    const chargedTo = { runId: "measured", attemptId };
    await ledger.start({ id, chargedTo, model: "claude-haiku-5-5", maxMicroUsd });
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
    ...{ spentMicroUsd: 150, heldMicroUsd: 0, tokens },
  });
  const run = await readRunBudget(pool, "measured");
  expect(run).toMatchObject({ spentMicroUsd: 150 + 50, heldMicroUsd: 300 - 50 });
  expect((await readMonthBudget(pool)).spentMicroUsd).toBe(before.spentMicroUsd + 150 + 50 - 20);

  // Its harness was killed, so nobody will ever say what it cost.
  await ask("silent", "never-ends", 40);
  expect((await readRunBudget(pool, "measured")).heldMicroUsd).toBe(250 + 40);
  expect(await readModelUse(pool, "measured", "silent")).toMatchObject({ heldMicroUsd: 40 });
  // What an attempt under way has reserved covers it, unless it could cost more.
  await ask("going", "covered", 200);
  expect((await readRunBudget(pool, "measured")).heldMicroUsd).toBe(250 + 40);
  await ask("going", "too-much", 100);
  expect((await readRunBudget(pool, "measured")).heldMicroUsd).toBe(300 + 40);

  await expect(ledger.end("one", { microUsd: 0 })).rejects.toThrow("no unfinished request");
  await expect(ask("unknown", "three", 1)).rejects.toThrow("foreign key");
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
