import { setTimeout as delay } from "node:timers/promises";

import { DEFAULT_LIMITS, startControlPlane, type ControlPlane } from "@artisan/control-plane";
import { modelLedger, readMonthBudget } from "@artisan/db";
import { recordings } from "@artisan/runner";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";

import { useDatabase } from "../../../packages/db/test/test-database.ts";
import { useRuns } from "./runs.ts";
import { SETUP, TIMING } from "./setup.ts";
import { agent, endless, finished, usage, World } from "./world.ts";

// The monthly limit covers every run in the database, so each test sets the limit it needs.
// Many steps, each with several transactions, can be slow on a busy machine.
vi.setConfig({ testTimeout: 20_000 });

const database = useDatabase();
const world = new World();
let plane: ControlPlane;
beforeAll(async () => {
  plane = await startControlPlane({
    ...SETUP,
    databaseUrl: database.url,
    runner: world,
    sandboxes: world.sandboxes,
    code: world.code,
    integrator: world.integrator,
    briefWriter: world.briefWriter,
    issues: world.issues,
    timing: TIMING,
  });
});
afterAll(() => plane.shutdown());
const runs = useRuns(database.pool, () => plane);

const DOLLAR = 1_000_000;
const works = (microUsd = 1000) => agent(usage(microUsd), finished());
const committed = async () => {
  const { spentMicroUsd, heldMicroUsd } = await readMonthBudget(database.pool);
  return spentMicroUsd + heldMicroUsd;
};

it("pauses a run that is over budget without starting anything new", async () => {
  const attempts = recordings.overBudget.attempts.filter(({ role }) => role === "implementer");
  world.script("over", { attempts: [...attempts, works()] });
  await runs.begin("over", { ...DEFAULT_LIMITS, microUsd: 176_000 });

  const why = await runs.whyPaused("over");
  expect(why).toMatchObject({ reason: "run_limit", resumeTo: "running" });
  expect(why.explanation).toContain("$0.18");
  const types = await runs.types("over");
  expect(types.slice(-3)).toEqual(["attempt.finished", "sandbox.ended", "run.paused"]);
  expect(types.filter((type) => type === "attempt.started")).toHaveLength(1);
  expect(types.filter((type) => type === "sandbox.created")).toHaveLength(1);
  expect(types).not.toContain("run.checks_started");
  expect(await runs.find("over", "budget.warned")).toHaveLength(1);

  // Resuming without more money changes nothing, and with more it carries on.
  await runs.resume("over");
  await runs.untilEvent("over", "run.paused", 2);
  expect(await runs.find("over", "attempt.started")).toHaveLength(1);
  await runs.limit("over", DEFAULT_LIMITS);
  await runs.resume("over");
  await runs.untilOpen("over");
  const [, second] = await runs.find("over", "attempt.started");
  expect(second?.payload.reservedMicroUsd).toBe(DOLLAR - 179_600);
});

/** Uses the model as a program in the sandbox can, without the agent's knowledge. */
const useModel = async (runId: string, lostMicroUsd = 39_000) => {
  await runs.untilEvent(runId, "attempt.started");
  const [attempt] = await runs.find(runId, "attempt.started");
  const chargedTo = { runId, attemptId: attempt?.attemptId ?? "" };
  const ledger = modelLedger(database.pool);
  const request = { chargedTo, model: "fake" };
  await ledger.start({ ...request, id: `${runId}-ended`, maxMicroUsd: 60_000 });
  await ledger.end(`${runId}-ended`, { microUsd: 60_000 });
  // Its harness was killed, so it may have cost this much.
  await ledger.start({ ...request, id: `${runId}-lost`, maxMicroUsd: lostMicroUsd });
  // Otherwise it would go on using up the month in the tests after this one.
  onTestFinished(() => ledger.end(`${runId}-lost`, { microUsd: 0 }));
};

it("says how much is used when the agent reported less than was measured", async () => {
  world.script("silent", {
    attempts: [agent([300, finished()]), works()],
    check: () => 1,
    speed: "normal",
  });
  await runs.begin("silent", { ...DEFAULT_LIMITS, microUsd: 100_000 });
  await useModel("silent");
  const why = await runs.whyPaused("silent");
  expect(why).toMatchObject({ reason: "run_limit", usedMicroUsd: 99_000 });
  expect(why.explanation).toContain("$0.10 of its $0.10");
});

it("warns at 80% of what was measured, even if the agent reports nothing", async () => {
  world.script("unwarned", { attempts: [agent([300, finished()])], speed: "normal" });
  await runs.begin("unwarned", { ...DEFAULT_LIMITS, microUsd: 70_000 });
  await useModel("unwarned", 9000);
  await runs.untilOpen("unwarned");
  const warnings = await runs.find("unwarned", "budget.warned");
  expect(warnings.map(({ payload }) => payload)).toEqual([
    { scope: "run", spentMicroUsd: 60_000, limitMicroUsd: 70_000 },
  ]);
});

/** An agent that only starts, and says nothing about what it spends. */
const silent = () =>
  agent({ type: "action_started", actionId: "a", kind: "command", summary: "Work" }, [
    3_600_000,
    finished(),
  ]);

it("stops an agent whose request did not fit in the limit, though it reports nothing", async () => {
  world.script("refused", { attempts: [silent(), works()], speed: "normal" });
  await runs.begin("refused", { ...DEFAULT_LIMITS, microUsd: 200_000 });
  await runs.untilEvent("refused", "agent.action_started");
  const chargedTo = { runId: "refused", attemptId: "attempt-1" };
  const ledger = modelLedger(database.pool);
  const ask = (id: string, maxMicroUsd: number) =>
    ledger.start({ id, chargedTo, model: "fake", maxMicroUsd });
  await ask("refused-1", 180_000);
  const tokens = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 };
  await ledger.end("refused-1", { microUsd: 61_000, tokens });
  expect(await ask("refused-2", 144_000)).toMatchObject({ reason: "over_limit" });
  await ledger.refuse({ chargedTo, maxMicroUsd: 144_000 });

  const why = await runs.whyPaused("refused");
  expect(why).toMatchObject({
    ...{ reason: "run_limit", usedMicroUsd: 61_000, neededMicroUsd: 144_000 },
  });
  expect(why.explanation).toContain("could cost up to $0.15, and the run's limit has $0.13 left");
  const [ended] = await runs.find("refused", "attempt.finished");
  expect(ended?.payload.outcome).toBe("limit_reached");
  const spent = await runs.find("refused", "spend.recorded");
  expect(spent.map(({ payload }) => payload)).toEqual([{ totalMicroUsd: 61_000, tokens }]);

  // Another agent would soon be refused too, so none starts until there is enough.
  await runs.resume("refused");
  await runs.until("the run has paused again", async () => {
    return (await runs.find("refused", "run.paused")).length === 2;
  });
  const [first, again] = await runs.find("refused", "run.paused");
  expect(again?.payload).toEqual(first?.payload);
  expect(await runs.find("refused", "sandbox.created")).toHaveLength(1);
  await runs.limit("refused", DEFAULT_LIMITS);
  await runs.resume("refused");
  await runs.untilOpen("refused");
});

it("says so when both the run and the month are too low for a refused request", async () => {
  world.script("both", { attempts: [silent()], speed: "normal" });
  const limits = { ...DEFAULT_LIMITS, microUsd: 500_000 };
  await runs.draft("both", limits);
  await runs.limitMonth((await committed()) + 300_000);
  try {
    await runs.approve("both", limits);
    await runs.untilEvent("both", "agent.action_started");
    const chargedTo = { runId: "both", attemptId: "attempt-1" };
    await modelLedger(database.pool).refuse({ chargedTo, maxMicroUsd: 600_000 });
    const why = await runs.whyPaused("both");
    expect(why).toMatchObject({ reason: "month_limit", neededMicroUsd: 600_000 });
    expect(why.explanation).toBe(
      "The agent's next request could cost up to $0.60. The run's limit has $0.50 left and this month's has $0.30. Raise both limits to continue.",
    );
  } finally {
    await runs.limitMonth(20 * DOLLAR);
  }
});

it("asks for enough for a refused request, even when the run has almost nothing left", async () => {
  world.script("almost", { attempts: [silent()], speed: "normal" });
  await runs.begin("almost", { ...DEFAULT_LIMITS, microUsd: 60_000 });
  await runs.untilEvent("almost", "agent.action_started");
  const chargedTo = { runId: "almost", attemptId: "attempt-1" };
  const ledger = modelLedger(database.pool);
  await ledger.start({ id: "almost-1", chargedTo, model: "fake", maxMicroUsd: 50_000 });
  await ledger.end("almost-1", { microUsd: 50_000 });
  await ledger.refuse({ chargedTo, maxMicroUsd: 400_000 });
  expect(await runs.whyPaused("almost")).toMatchObject({
    ...{ reason: "run_limit", neededMicroUsd: 400_000 },
  });
});

it("records what was measured, and not what the agent says it spent", async () => {
  world.script("modest", {
    attempts: [agent([500, usage(5)], [600, finished()])],
    speed: "normal",
  });
  await runs.begin("modest");
  await useModel("modest");
  await runs.untilOpen("modest");
  const spent = await runs.find("modest", "spend.recorded");
  expect(spent.map(({ payload }) => payload.totalMicroUsd)).toEqual([60_000]);
});

it("says how much is used when a person pauses the run", async () => {
  world.script("paused", { attempts: [endless()] });
  await runs.begin("paused");
  await useModel("paused");
  await runs.pause("paused");
  expect(await runs.whyPaused("paused")).toMatchObject({
    ...{ reason: "requested", usedMicroUsd: 99_000 },
  });
});

it("waits for the cost of a request that ends just after its sandbox", async () => {
  world.script("settles", { attempts: [endless()] });
  await runs.begin("settles");
  await runs.untilEvent("settles", "attempt.started");
  const ledger = modelLedger(database.pool);
  const chargedTo = { runId: "settles", attemptId: "attempt-1" };
  await ledger.start({ id: "settles-1", chargedTo, model: "fake", maxMicroUsd: 970_000 });

  // The egress proxy learns what was read only after the program in the sandbox is gone.
  const { sandboxes } = world;
  const destroy = sandboxes.destroy.bind(sandboxes);
  const ended: Promise<void>[] = [];
  sandboxes.destroy = async (ref) => {
    await destroy(ref);
    ended.push(delay(100).then(() => ledger.end("settles-1", { microUsd: 20_000 })));
  };
  try {
    await runs.pause("settles");
    expect(await runs.whyPaused("settles")).toMatchObject({ usedMicroUsd: 20_000 });
  } finally {
    sandboxes.destroy = destroy;
    await Promise.all(ended);
  }
  const spent = await runs.find("settles", "spend.recorded");
  expect(spent.at(-1)?.payload.totalMicroUsd).toBe(20_000);
});

it("stops an agent that goes past its limit, even if it does not stop itself", async () => {
  world.script("ignores-limit", {
    attempts: [agent(usage(60_000), [3_600_000, finished()])],
    speed: "normal",
    obeys: { microUsd: DOLLAR, minutes: 600 },
  });
  await runs.begin("ignores-limit", { ...DEFAULT_LIMITS, microUsd: 60_000 });
  expect(await runs.whyPaused("ignores-limit")).toMatchObject({ reason: "run_limit" });
  const [ended] = await runs.find("ignores-limit", "attempt.finished");
  expect(ended?.payload.outcome).toBe("limit_reached");
});

it("stops an agent that runs out of time, even if it does not stop itself", async () => {
  world.script("ignores-time", {
    attempts: [endless()],
    speed: "normal",
    obeys: { microUsd: DOLLAR, minutes: 6000 },
  });
  await runs.begin("ignores-time", { ...DEFAULT_LIMITS, minutes: 5 });
  await runs.untilEvent("ignores-time", "spend.recorded");
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
  // In small steps, because one that falls between two reads does not count as work.
  const ticking = setInterval(() => vi.setSystemTime(Date.now() + 60_000), 50);
  try {
    await runs.untilEvent("ignores-time", "attempt.finished");
  } finally {
    clearInterval(ticking);
    vi.useRealTimers();
  }
  expect(await runs.whyPaused("ignores-time")).toMatchObject({ reason: "run_limit" });
  const [ended] = await runs.find("ignores-time", "attempt.finished");
  expect(ended?.payload.outcome).toBe("limit_reached");
  expect(ended?.payload.workedMs).toBeGreaterThanOrEqual(5 * 60_000);
});

it("gives an agent all of its time, however long the setup took", async () => {
  let loads = 0;
  world.script("slow-setup", {
    attempts: [agent([300, finished()])],
    speed: "normal",
    whileLoading: () => {
      // The check loads the code too, which is after the clock is set right.
      if (loads++ === 0) vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 10 * 60_000 });
      return Promise.resolve();
    },
  });
  try {
    await runs.begin("slow-setup", { ...DEFAULT_LIMITS, minutes: 5 });
    await runs.untilOpen("slow-setup");
  } finally {
    vi.useRealTimers();
  }
  const [ended] = await runs.find("slow-setup", "attempt.finished");
  expect(ended?.payload.outcome).toBe("completed");
  expect(ended?.payload.workedMs).toBeLessThan(60_000);
});

it("counts the time in which an agent did not answer", async () => {
  world.script("no-answer", {
    attempts: [agent(usage(1000), [1200, finished()])],
    speed: "normal",
    hangs: ["steer"],
  });
  await runs.begin("no-answer");
  await runs.untilEvent("no-answer", "spend.recorded");
  for (const text of ["One", "Two", "Three"]) await runs.steer("no-answer", text);
  await runs.untilEvent("no-answer", "attempt.finished");
  const [ended] = await runs.find("no-answer", "attempt.finished");
  expect(ended?.payload.workedMs).toBeGreaterThan(1000);
  // Its messages went to another agent, which would hold on to some of the month's money.
  await runs.pause("no-answer");
  await runs.whyPaused("no-answer");
});

it("saves an agent's work before its sandbox ends, also after a long outage", async () => {
  let loads = 0;
  world.script("late", {
    attempts: [endless()],
    speed: "normal",
    whileLoading: () => {
      // The sandbox lasts for 30 minutes more than the agent may work.
      if (loads++ === 0) vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 30 * 60_000 });
      return Promise.resolve();
    },
  });
  try {
    await runs.begin("late", { ...DEFAULT_LIMITS, minutes: 5 });
    await runs.untilEvent("late", "attempt.finished");
  } finally {
    vi.useRealTimers();
  }
  const [ended] = await runs.find("late", "attempt.finished");
  expect(ended?.payload).toMatchObject({
    ...{ outcome: "limit_reached", commit: expect.any(String) as string },
  });
});

it("stops an agent that spends too much while a message to it never arrives", async () => {
  world.script("hanging-steer", {
    attempts: [agent(usage(1000), [600, usage(70_000)], [3_600_000, finished()])],
    speed: "normal",
    obeys: { microUsd: DOLLAR, minutes: 600 },
    hangs: ["steer"],
  });
  await runs.begin("hanging-steer", { ...DEFAULT_LIMITS, microUsd: 60_000 });
  await runs.untilEvent("hanging-steer", "spend.recorded");
  await runs.steer("hanging-steer", "message-1");
  expect(await runs.whyPaused("hanging-steer")).toMatchObject({ reason: "run_limit" });
});

it("pauses when the run is out of sandboxes, and the check waits for more", async () => {
  world.script("sandboxes", { attempts: [works()] });
  await runs.begin("sandboxes", { ...DEFAULT_LIMITS, sandboxes: 1 });
  expect(await runs.whyPaused("sandboxes")).toMatchObject({
    reason: "run_limit",
    resumeTo: "checking",
  });
  await runs.limit("sandboxes", DEFAULT_LIMITS);
  await runs.resume("sandboxes");
  await runs.untilOpen("sandboxes");
  expect(await runs.find("sandboxes", "attempt.started")).toHaveLength(1);
});

it("pauses when the run has worked for its limit of minutes", async () => {
  await runs.draft("minutes");
  // An earlier check that ran for an hour.
  await database.pool.query(
    `insert into check_result (run_id, id, command, commit, started_at, finished_at, result,
       exit_code)
     values ('minutes', 'old', 'true', $1, clock_timestamp() - interval '1 hour',
       clock_timestamp(), 'passed', 0)`,
    ["a".repeat(40)],
  );
  world.script("minutes", { attempts: [works()] });
  await runs.approve("minutes");
  const why = await runs.whyPaused("minutes");
  expect(why.reason).toBe("run_limit");
  expect(why.explanation).toContain("60 minutes");
});

it("does not count drafting, so that a run of one minute can still start an agent", async () => {
  world.script("one-minute", { attempts: [works()] });
  const limits = { ...DEFAULT_LIMITS, minutes: 1 };
  await runs.draft("one-minute", limits);
  await database.pool.query(
    `update attempt set started_at = started_at - interval '2 minutes', worked_ms = 120000
     where run_id = 'one-minute'`,
  );
  await runs.approve("one-minute", limits);
  // The agent used some of the minute, so the check waits for more time.
  expect(await runs.whyPaused("one-minute")).toMatchObject({ resumeTo: "checking" });
  expect(await runs.find("one-minute", "attempt.started")).toHaveLength(1);
});

it("runs a check again after more time is allowed, if it ran out of time", async () => {
  let checks = 0;
  world.script("slow-check", {
    attempts: [works()],
    check: (process) => {
      process.stdout("still going");
      return ++checks === 1 ? new Promise(() => undefined) : 0;
    },
  });
  const { sandboxes } = world;
  const exec = sandboxes.exec.bind(sandboxes);
  sandboxes.exec = (ref, command) => exec(ref, { ...command, maxSeconds: 0.2 });
  try {
    await runs.begin("slow-check");
    expect(await runs.whyPaused("slow-check")).toMatchObject({
      reason: "run_limit",
      resumeTo: "checking",
    });
  } finally {
    sandboxes.exec = exec;
  }
  const [ended] = await runs.find("slow-check", "check.finished");
  expect(ended?.payload).toMatchObject({ result: "could_not_run", log: { id: "check-1-log" } });

  await runs.resume("slow-check");
  await runs.untilOpen("slow-check");
  expect(await runs.find("slow-check", "attempt.started")).toHaveLength(1);
});

it("refuses a new run while the month is used up, and pauses the ones there are", async () => {
  world.script("existing", { attempts: [works()] });
  await runs.draft("existing");
  await runs.limitMonth(await committed());
  try {
    await expect(runs.draft("blocked")).rejects.toMatchObject({ name: "MonthLimitError" });
    expect(await runs.types("blocked")).toEqual([]);

    await runs.approve("existing");
    expect(await runs.whyPaused("existing")).toMatchObject({ reason: "month_limit" });
    expect(await runs.types("existing")).not.toContain("attempt.started");
  } finally {
    await runs.limitMonth(20 * DOLLAR);
  }
  await runs.draft("blocked");
  await runs.resume("existing");
  await runs.untilOpen("existing");
});

it("never reserves more than the month has left, even for runs that start together", async () => {
  const names = ["race-1", "race-2", "race-3", "race-4"];
  for (const name of names) {
    world.script(name, { attempts: [endless()], speed: "normal" });
    await runs.draft(name);
  }
  const limit = (await committed()) + 2.5 * DOLLAR;
  await runs.limitMonth(limit);
  try {
    await Promise.all(names.map((name) => runs.approve(name)));
    await runs.until("every run has started or paused", async () => {
      const seen = await Promise.all(names.map((name) => runs.types(name)));
      return seen.every(
        (types) => types.includes("attempt.started") || types.includes("run.paused"),
      );
    });
    const started = await Promise.all(names.map((name) => runs.find(name, "attempt.started")));
    const reserved = started.flat().map((event) => event.payload.reservedMicroUsd);
    expect(reserved.sort((a, b) => a - b)).toEqual([0.5 * DOLLAR, DOLLAR, DOLLAR]);
    expect(await committed()).toBe(limit);
  } finally {
    await runs.limitMonth(20 * DOLLAR);
  }
  for (const name of names) {
    await runs.stop(name);
    await runs.untilStatus(name, "stopped");
  }
  // What the stopped agents did not spend is free again.
  expect(await committed()).toBeLessThan(limit - 2 * DOLLAR);
});

it("warns once at 80% of the month, and again after the limit is raised", async () => {
  const warningsAfter = async (runId: string, microUsd: number) => {
    world.script(runId, { attempts: [agent(usage(microUsd - 1), usage(microUsd), finished())] });
    await runs.begin(runId);
    await runs.untilOpen(runId);
    const warnings = await runs.find(runId, "budget.warned");
    return warnings.filter((event) => event.payload.scope === "month").length;
  };
  const { spentMicroUsd } = await readMonthBudget(database.pool);
  const limit = Math.ceil(spentMicroUsd / 0.8) + 200_000;
  await runs.limitMonth(limit);
  try {
    expect(await warningsAfter("warn-1", 1000)).toBe(0);
    expect(await warningsAfter("warn-2", 165_000)).toBe(1);
    expect(await warningsAfter("warn-3", 1000)).toBe(0);
    await runs.limitMonth(limit + 1);
    expect(await warningsAfter("warn-4", 1000)).toBe(1);
  } finally {
    await runs.limitMonth(20 * DOLLAR);
  }
});
