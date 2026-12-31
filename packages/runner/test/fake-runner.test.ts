import type { AgentEvent, AgentRef, AgentWork } from "@artisan/core";
import { FakeAgentRunner, recordedAttemptSchema, type RecordedAttempt } from "@artisan/runner";
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.useRealTimers();
});

const tokens = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
const transcript = { id: "transcript-1", mediaType: "application/jsonl" };

const work: AgentWork = {
  idempotencyKey: "attempt-1",
  role: "implementer",
  model: "fake",
  instructions: "Add CSV export",
  acceptanceCriteria: [],
  references: [],
  editablePaths: ["src/**"],
  limits: { microUsd: 1000, minutes: 10 },
};

const attempt: RecordedAttempt = {
  attemptId: "recorded-1",
  role: "implementer",
  timeline: [
    { atMs: 0, event: { seq: 1, type: "text", text: "Reading." } },
    { atMs: 2000, event: { seq: 2, type: "usage", totalMicroUsd: 400, tokens } },
    { atMs: 2000, event: { seq: 3, type: "steer_received", messageId: "from-the-recording" } },
    { atMs: 5000, event: { seq: 4, type: "usage", totalMicroUsd: 900, tokens } },
    { atMs: 60_000, event: { seq: 5, type: "finished", outcome: "completed", transcript } },
  ],
};
const review: RecordedAttempt = {
  attemptId: "recorded-2",
  role: "reviewer",
  timeline: [{ atMs: 0, event: { seq: 1, type: "finished", outcome: "completed" } }],
};

const types = (events: AgentEvent[]) => events.map((event) => event.type);
async function collect(runner: FakeAgentRunner, ref: AgentRef, afterSeq = 0) {
  const events: AgentEvent[] = [];
  for await (const event of runner.events(ref, afterSeq)) events.push(event);
  return events;
}
/** Starts reading at once and shows what has arrived so far. */
function watch(runner: FakeAgentRunner, ref: AgentRef) {
  const seen: AgentEvent[] = [];
  const done = (async () => {
    for await (const event of runner.events(ref, 0)) seen.push(event);
  })();
  return { seen, done };
}

describe("playing a recording", () => {
  it("plays at full speed without waiting", async () => {
    const runner = new FakeAgentRunner([attempt], { speed: "full" });
    const started = Date.now();
    const events = await collect(runner, await runner.start(work));
    expect(Date.now() - started).toBeLessThan(1000);
    expect(types(events)).toEqual(["text", "usage", "usage", "finished"]);
    expect(events.at(-1)).toMatchObject({ outcome: "completed", transcript });
  });

  it("keeps the recorded times at normal speed", async () => {
    vi.useFakeTimers();
    const runner = new FakeAgentRunner([attempt], { speed: "normal" });
    const { seen, done } = watch(runner, await runner.start(work));
    const countAfter = async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms);
      return seen.length;
    };
    expect(await countAfter(1999)).toBe(1);
    expect(await countAfter(1)).toBe(2);
    expect(await countAfter(2999)).toBe(2);
    expect(await countAfter(1)).toBe(3);
    expect(await countAfter(54_999)).toBe(3);
    expect(await countAfter(1)).toBe(4);
    await done;
  });

  it("continues after any event, for a reader that comes back later", async () => {
    const runner = new FakeAgentRunner([attempt], { speed: "full" });
    const ref = await runner.start(work);
    const all = await collect(runner, ref);
    expect(all.map((event) => event.seq)).toEqual([1, 2, 3, 4]);
    for (const { seq } of all) {
      const stored = JSON.parse(JSON.stringify(ref)) as AgentRef;
      expect(await collect(runner, stored, seq)).toEqual(all.slice(seq));
    }
  });
});

describe("starting", () => {
  it("returns the same agent for a repeated key", async () => {
    const runner = new FakeAgentRunner([attempt], { speed: "full" });
    const [first, second] = await Promise.all([runner.start(work), runner.start(work)]);
    expect(second).toEqual(first);
  });

  it("plays the next attempt recorded for the role, and refuses when none is left", async () => {
    const second: RecordedAttempt = {
      ...attempt,
      timeline: [{ atMs: 0, event: { seq: 1, type: "finished", outcome: "interrupted" } }],
    };
    const runner = new FakeAgentRunner([attempt, review, second], { speed: "full" });
    const outcome = async (idempotencyKey: string, role: AgentWork["role"]) =>
      (await collect(runner, await runner.start({ ...work, idempotencyKey, role }))).at(-1);

    expect(await outcome("a", "implementer")).toMatchObject({ outcome: "completed", transcript });
    expect(await outcome("b", "implementer")).toMatchObject({ outcome: "interrupted" });
    expect(await outcome("c", "reviewer")).toMatchObject({ outcome: "completed" });
    await expect(outcome("d", "implementer")).rejects.toThrow("no implementer attempt left");
  });
});

describe("steering", () => {
  it("reports each message once, however often it is sent", async () => {
    vi.useFakeTimers();
    const runner = new FakeAgentRunner([attempt], { speed: "normal" });
    const ref = await runner.start(work);
    const { seen, done } = watch(runner, ref);
    await vi.advanceTimersByTimeAsync(1000);
    const message = { id: "message-1", text: "Keep the column order" };
    await Promise.all([runner.steer(ref, message), runner.steer(ref, message)]);
    await vi.runAllTimersAsync();
    await runner.steer(ref, { ...message, id: "too-late" });
    await done;

    expect(types(seen)).toEqual(["text", "steer_received", "usage", "usage", "finished"]);
    expect(seen[1]).toEqual({ seq: 2, type: "steer_received", messageId: "message-1" });
    expect(await collect(runner, ref)).toEqual(seen);
  });
});

describe("stopping", () => {
  it.each([
    ["pause", "interrupted"],
    ["stop", "interrupted"],
    ["limit_reached", "limit_reached"],
  ] as const)("for %s ends at once as %s, with the transcript", async (reason, outcome) => {
    vi.useFakeTimers();
    const runner = new FakeAgentRunner([attempt], { speed: "normal" });
    const ref = await runner.start(work);
    const { seen, done } = watch(runner, ref);
    await vi.advanceTimersByTimeAsync(1000);
    await runner.stop(ref, reason);
    await done;
    expect(seen.slice(1)).toEqual([{ seq: 2, type: "finished", outcome, transcript }]);

    await vi.runAllTimersAsync();
    expect(await collect(runner, ref)).toEqual(seen);
  });

  it("does nothing to an agent that has finished", async () => {
    const runner = new FakeAgentRunner([attempt], { speed: "full" });
    const ref = await runner.start(work);
    const before = await collect(runner, ref);
    await runner.stop(ref, "stop");
    expect(await collect(runner, ref)).toEqual(before);
  });
});

describe("limits", () => {
  const finish = async (limits: AgentWork["limits"]) => {
    const runner = new FakeAgentRunner([attempt], { speed: "full" });
    return collect(runner, await runner.start({ ...work, limits }));
  };

  it("stops once the reported cost reaches the money limit", async () => {
    const events = await finish({ microUsd: 400, minutes: 10 });
    expect(types(events)).toEqual(["text", "usage", "finished"]);
    expect(events.at(-1)).toMatchObject({ outcome: "limit_reached", transcript });
    expect((await finish({ microUsd: 901, minutes: 10 })).at(-1)).toMatchObject({
      outcome: "completed",
    });
  });

  it("stops at the time limit, counted in recorded time", async () => {
    const events = await finish({ microUsd: 1000, minutes: 0.5 });
    expect(types(events)).toEqual(["text", "usage", "usage", "finished"]);
    expect(events.at(-1)).toMatchObject({ outcome: "limit_reached" });
  });
});

it("refuses a recorded attempt that does not end once, or is out of order", () => {
  const accepts = (timeline: unknown[]) =>
    recordedAttemptSchema.safeParse({ ...attempt, timeline }).success;
  const text = (seq: number, atMs: number) => ({ atMs, event: { seq, type: "text", text: "a" } });
  const finished = (seq: number, atMs: number) => ({
    atMs,
    event: { seq, type: "finished", outcome: "completed" },
  });
  expect(accepts([text(1, 0), finished(2, 5)])).toBe(true);
  expect(accepts([])).toBe(false);
  expect(accepts([text(1, 0)])).toBe(false);
  expect(accepts([finished(1, 0), finished(2, 5)])).toBe(false);
  expect(accepts([text(1, 5), finished(2, 0)])).toBe(false);
  expect(accepts([text(2, 0), finished(3, 5)])).toBe(false);
});
