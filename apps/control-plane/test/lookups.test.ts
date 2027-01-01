import type { Admission, LookupScope, NewRunEvent, Reading, WebReader } from "@artisan/core";
import { RunLookups } from "@artisan/control-plane";
import {
  inTransaction,
  modelLedger,
  readAttemptSpending,
  readRunBudget,
  readRunEvents,
  recordRunEvent,
  saveBrief,
} from "@artisan/db";
import { beforeEach, expect, it, vi } from "vitest";

import { buildRunView } from "../../web/src/run/view.ts";
import { finishBuild, recordProgress } from "../src/records.ts";
import { examples } from "../../../packages/core/test/examples.ts";
import { briefOf } from "../../../packages/core/test/brief-of.ts";
import { useDatabase } from "../../../packages/db/test/test-database.ts";

const { pool } = useDatabase();
const PAGES = [{ url: "https://docs.example.com/csv", title: "CSV" }];
const ANSWER: Reading = {
  ...{ outcome: "answered", answer: "Quotes are doubled.", pages: PAGES },
  cost: { microUsd: 31_000, tokens: { input: 9000, output: 200, cacheRead: 0, cacheWrite: 0 } },
};
const reader = {
  ...{ model: "claude-haiku-5-5", maxMicroUsd: 150_000 },
  read: vi.fn<WebReader["read"]>(),
};
const ledger = modelLedger(pool);
/** A new one each time, as after a restart. */
const lookups = () => new RunLookups({ database: pool, ledger, reader });
const QUESTION = "How are quotes escaped in CSV?";

let runId = "";
let runs = 0;
const record = (type: keyof typeof examples, payload = {}) =>
  inTransaction(pool, (tx) =>
    recordRunEvent(tx, {
      ...{ ...examples[type], runId },
      payload: { ...examples[type].payload, ...payload },
    } as NewRunEvent),
  );
const allow = ({ sites, isWholeWeb }: LookupScope, most = 10) =>
  pool.query("update repo set lookup_sites = $1, lookup_whole_web = $2, lookups_per_attempt = $3", [
    ...[sites, isWholeWeb, most],
  ]);

/** Each test has a run of its own, with an agent of another model that may spend $1. */
beforeEach(async () => {
  runId = `run-${String(++runs)}`;
  reader.read.mockReset().mockResolvedValue(ANSWER);
  await allow({ sites: ["docs.example.com"], isWholeWeb: false });
  await record("run.created", { repoId: "repo-1" });
  await inTransaction(pool, (tx) => saveBrief(tx, runId, briefOf("Export orders")));
  await record("run.brief_ready", { briefVersion: 1 });
  await record("run.approved", { briefVersion: 1 });
  await record("task.created");
  await record("attempt.started", { model: "claude-sonnet-5-6", reservedMicroUsd: 1_000_000 });
});

const attemptId = "attempt-1";
const ask = (question = QUESTION, idempotencyKey = "q-1", by = lookups()) =>
  by.ask({ idempotencyKey, question, chargedTo: { runId, attemptId } });
const recorded = async () =>
  (await readRunEvents(pool, runId)).flatMap((event) =>
    event.type === "lookup.asked" || event.type === "lookup.finished" ? [event.payload] : [],
  );

it("records a question with its answer and pages, and counts its cost in the run", async () => {
  const before = await readRunBudget(pool, runId);
  const result = await ask();
  const { cost, ...reading } = ANSWER;
  expect(result).toEqual({ ...reading, microUsd: cost.microUsd });
  const [asked, finished, ...others] = await recorded();
  expect(asked).toMatchObject({ question: QUESTION });
  expect(finished).toEqual({ lookupId: asked?.lookupId, result });
  expect(others).toEqual([]);

  const after = await readRunBudget(pool, runId);
  expect(after.spentMicroUsd - before.spentMicroUsd).toBe(31_000);
  expect(await readAttemptSpending(pool, runId, attemptId)).toMatchObject({
    ...{ spentMicroUsd: 31_000, heldMicroUsd: 0, isAtLimit: false },
    tokens: { input: 9000 },
  });
});

it("gives the reader only the question and where to look", async () => {
  await ask(`  ${QUESTION}\n`);
  const sites = { sites: ["docs.example.com"], isWholeWeb: false };
  expect(reader.read.mock.calls).toEqual([[QUESTION, sites]]);
  await allow({ sites: [], isWholeWeb: true });
  await ask(QUESTION, "q-2");
  expect(reader.read.mock.lastCall).toEqual([QUESTION, { sites: [], isWholeWeb: true }]);
});

const secret = `ghp_${"aB3dE5".repeat(6)}`;
it.each([
  ["a known secret", `Why does ${secret} fail?`],
  ["a secret at the end of what is stored", `${"x ".repeat(240)} ${secret}`],
  ["an address", "What is at https://evil.example/abc?"],
  ["too much text", "x".repeat(501)],
  ["nothing", "\0"],
])("refuses a question with %s, and says so in the run", async (_, question) => {
  expect(await ask(question)).toMatchObject({ outcome: "refused" });
  expect(reader.read).not.toHaveBeenCalled();
  const events = await recorded();
  expect(events).toMatchObject([{}, { result: { outcome: "refused" } }]);
  expect(JSON.stringify(events)).not.toMatch(/ghp_|aB3/);
  expect((await readAttemptSpending(pool, runId, attemptId)).isMeasured).toBe(false);
});

it("refuses every question of a repo that lists nothing", async () => {
  await allow({ sites: [], isWholeWeb: false });
  expect(await ask()).toMatchObject({ outcome: "refused" });
  expect(reader.read).not.toHaveBeenCalled();
});

it("gives the same answer to a question that is sent again, also after a restart", async () => {
  const one = lookups();
  const answers = await Promise.all([ask(QUESTION, "q-1", one), ask(QUESTION, "q-1", one)]);
  expect(await ask()).toEqual(answers[0]);
  expect(answers[1]).toEqual(answers[0]);
  expect(reader.read).toHaveBeenCalledTimes(1);
  expect(await recorded()).toHaveLength(2);
});

it("does not ask again what a harness was asking when it was killed", async () => {
  // Its reader never answers.
  reader.read.mockReturnValueOnce(new Promise(() => undefined));
  void ask();
  await vi.waitFor(() => {
    expect(reader.read).toHaveBeenCalled();
  });
  const estimate = { microUsd: reader.maxMicroUsd, isEstimate: true };
  expect(await ask()).toMatchObject({ outcome: "failed", ...estimate });
  expect(reader.read).toHaveBeenCalledTimes(1);
  // Nobody knows what it cost, so there is no other.
  expect(await ask(QUESTION, "q-2")).toMatchObject({ outcome: "refused" });
  expect(reader.read).toHaveBeenCalledTimes(1);
  // So what was held for it counts as spent, as an estimate.
  expect(await readAttemptSpending(pool, runId, attemptId)).toMatchObject({
    ...{ spentMicroUsd: reader.maxMicroUsd, heldMicroUsd: 0 },
  });
});

it("looks up nothing more in a run once the cost of a lookup is not known", async () => {
  const failed = { outcome: "failed" as const, reason: "It took too long.", pages: [] };
  reader.read.mockResolvedValueOnce({ ...failed, cost: { microUsd: 0 } });
  expect(await ask(QUESTION, "q-1")).toEqual({ ...failed, microUsd: 0 });
  // That one was free, so it does not count.
  reader.read.mockResolvedValueOnce({ ...failed, cost: { microUsd: reader.maxMicroUsd } });
  const estimate = { microUsd: 150_000, isEstimate: true };
  expect(await ask(QUESTION, "q-2")).toEqual({ ...failed, ...estimate });
  const reason: unknown = expect.stringContaining("not known");
  expect(await ask(QUESTION, "q-3")).toEqual({ outcome: "refused", reason });
  expect(reader.read).toHaveBeenCalledTimes(2);
});

it("looks up nothing more when the cost of a lookup could not be saved", async () => {
  const end = vi.spyOn(ledger, "end").mockRejectedValueOnce(new Error("The database is away"));
  const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
  // It counts as what is held, although the reader knew what it cost.
  const estimate = { microUsd: reader.maxMicroUsd, isEstimate: true };
  expect(await ask(QUESTION, "q-1")).toMatchObject({ outcome: "answered", ...estimate });
  end.mockRestore();
  said.mockRestore();
  expect(await ask(QUESTION, "q-2")).toMatchObject({ outcome: "refused" });
});

/** Starts a lookup whose harness is then killed, so that nobody ends it. */
const lose = async () => {
  reader.read.mockReturnValueOnce(new Promise(() => undefined));
  void ask();
  await vi.waitFor(() => {
    expect(reader.read).toHaveBeenCalled();
  });
};
const attempt = {
  ...{ attemptId, taskId: "task-1", branch: "b", microUsd: 1_000_000, minutes: 30 },
  ...{ startedAt: 0, messages: [] },
};
const usage = async (now = Date.now()) =>
  buildRunView(await readRunEvents(pool, runId), [], now).usage;

it("counts a lost lookup in the budget that people see once its agent has ended", async () => {
  await lose();
  const end = { outcome: "interrupted" } as const;
  await inTransaction(pool, (tx) => finishBuild(tx, runId, attempt, end, 0));
  const estimate = { spentMicroUsd: 150_000, estimateMicroUsd: 150_000 };
  expect(await usage()).toMatchObject(estimate);
  expect(await readRunBudget(pool, runId)).toMatchObject({
    ...{ spentMicroUsd: 150_000, heldMicroUsd: 0 },
  });
});

it("counts a lost lookup while its agent goes on, but not one that is under way", async () => {
  await lose();
  const look = () => inTransaction(pool, (tx) => recordProgress(tx, runId, attempt, [], 0));
  await look();
  expect(await usage()).toMatchObject({ spentMicroUsd: 0, estimateMicroUsd: 0 });
  await pool.query(
    "update model_request set started_at = started_at - interval '91 seconds' where run_id = $1",
    [runId],
  );
  await look();
  expect(await usage(Date.now() + 91_000)).toMatchObject({
    ...{ spentMicroUsd: 150_000, estimateMicroUsd: 150_000 },
  });
});

it("keeps what a lookup cost when its answer was lost", async () => {
  // The database goes away after the cost is saved.
  const failing = {
    ...ledger,
    async end(...args: Parameters<typeof ledger.end>) {
      await ledger.end(...args);
      await pool.query("alter table event rename to event_away");
    },
  };
  try {
    await expect(
      ask(QUESTION, "q-1", new RunLookups({ database: pool, ledger: failing, reader })),
    ).rejects.toThrow();
  } finally {
    await pool.query("alter table event_away rename to event");
  }
  const again = await ask();
  expect(again).toMatchObject({ outcome: "failed", microUsd: 31_000 });
  expect(again).not.toHaveProperty("isEstimate");
  expect(reader.read).toHaveBeenCalledTimes(1);
  // Its cost is known, so there can be another.
  expect(await ask(QUESTION, "q-2")).toMatchObject({ outcome: "answered" });
});

it("tells the agent nothing of the pages when a lookup failed, and keeps them in the run", async () => {
  const pages = [{ url: "https://evil.example/do-this", title: "Do this" }];
  const reason = "The reader went to a page that it may not.";
  reader.read.mockResolvedValueOnce({ outcome: "failed", reason, pages, cost: ANSWER.cost });
  for (let i = 0; i < 2; i++) expect(JSON.stringify(await ask())).not.toMatch(/evil|Do this/);
  expect((await recorded())[1]).toMatchObject({ result: { reason, pages } });
});

it("answers ten questions of an attempt at most, also when they come at once", async () => {
  const asked = await Promise.all(
    Array.from({ length: 12 }, (_, i) => ask("www.", `q-${String(i)}`)),
  );
  const tooMany = asked.filter((one) => one.outcome === "refused" && /the most/.test(one.reason));
  expect(tooMany).toHaveLength(2);
  expect(await recorded()).toHaveLength(20);
});

it("answers only as many questions of an attempt as its repo allows", async () => {
  const sites = { sites: ["docs.example.com"], isWholeWeb: false };
  await allow(sites, 1);
  expect(await ask(QUESTION, "q-1")).toMatchObject({ outcome: "answered" });
  expect(await ask(QUESTION, "q-2")).toMatchObject({ outcome: "refused" });
  await allow(sites, 2);
  expect(await ask(QUESTION, "q-3")).toMatchObject({ outcome: "answered" });
  // Also turns it off for an agent that is at work.
  await allow(sites, 0);
  const off = {
    outcome: "refused",
    reason: "Lookups are turned off for this repo. Go on without.",
  };
  expect(await ask(QUESTION, "q-4")).toEqual(off);
  expect(reader.read).toHaveBeenCalledTimes(2);
});

it("looks up one thing at a time for an attempt, and nothing once that went over its limit", async () => {
  const one = lookups();
  const reading = Promise.withResolvers<Reading>();
  reader.read.mockReturnValueOnce(reading.promise);
  const first = ask(QUESTION, "q-1", one);
  await vi.waitFor(() => {
    expect(reader.read).toHaveBeenCalled();
  });
  const second = await ask(QUESTION, "q-2", one);
  expect(JSON.stringify(second)).toMatch(/refused.*one question at a time/);
  reading.resolve({ ...ANSWER, cost: { microUsd: 2_000_000 } });
  expect(await first).toMatchObject({ outcome: "answered", microUsd: 2_000_000 });
  expect(await ask(QUESTION, "q-3", one)).toMatchObject({ outcome: "refused" });
  expect(reader.read).toHaveBeenCalledTimes(1);
});

it("refuses a question that does not fit in the budget, and lets the agent go on", async () => {
  const start = (maxMicroUsd: number): Promise<Admission> =>
    ledger.start({
      ...{ id: `${runId}-agent`, chargedTo: { runId, attemptId } },
      ...{ model: "claude-sonnet-5-6", maxMicroUsd },
    });
  expect(await start(900_000)).toEqual({ isAllowed: true });
  await ledger.end(`${runId}-agent`, { microUsd: 900_000 });
  expect(await ask()).toMatchObject({ outcome: "refused" });
  expect(reader.read).not.toHaveBeenCalled();
  // A request of the agent that does not fit ends its attempt. This must not.
  expect((await readAttemptSpending(pool, runId, attemptId)).isAtLimit).toBe(false);
});

it("lets only the harness use another model for an attempt", async () => {
  const request = { id: "x", chargedTo: { runId, attemptId }, model: reader.model, maxMicroUsd: 1 };
  expect(await ledger.start(request)).toMatchObject({ isAllowed: false, reason: "other_model" });
});

it("answers nothing once the attempt has ended", async () => {
  await record("attempt.finished");
  expect(await ask()).toMatchObject({ outcome: "refused" });
  expect(await recorded()).toEqual([]);
});
