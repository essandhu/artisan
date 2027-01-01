import {
  applyRunEvent,
  type AgentEvent,
  type AgentWork,
  type RunEvent,
  type RunState,
} from "@artisan/core";
import { FakeAgentRunner, findPrivate, recordings, type Recording } from "@artisan/runner";
import { describe, expect, it } from "vitest";

const finalState = (recording: Recording) =>
  recording.run.reduce<RunState | null>((state, event) => applyRunEvent(state, event), null);

type OfType<E extends { type: string }, T extends E["type"]> = Extract<E, { type: T }>;
const only = <E extends { type: string }, T extends E["type"]>(events: E[], type: T) =>
  events.filter((event): event is OfType<E, T> => event.type === type);

/** The parts of an attempt that the agent's stream and the run's log both hold. */
const fromAgent = (events: AgentEvent[]) => ({
  started: only(events, "action_started").map((e) => [e.actionId, e.kind, e.summary]),
  finished: only(events, "action_finished").map((e) => [e.actionId, e.outcome]),
  steered: only(events, "steer_received").map((e) => e.messageId),
  spent: only(events, "usage").map((e) => [e.totalMicroUsd, e.tokens]),
  end: only(events, "finished").map((e) => [e.outcome, e.transcript, e.question, e.failure]),
});
const fromLog = (events: RunEvent[]) => ({
  started: only(events, "agent.action_started").map(({ payload: p }) => [
    p.actionId,
    p.kind,
    p.summary,
  ]),
  finished: only(events, "agent.action_finished").map(({ payload: p }) => [p.actionId, p.outcome]),
  steered: only(events, "steer.delivered").map(({ payload: p }) => p.messageId),
  spent: only(events, "spend.recorded").map(({ payload: p }) => [p.totalMicroUsd, p.tokens]),
  end: only(events, "attempt.finished").map(({ payload: p }) => [
    p.outcome,
    p.transcript,
    p.question,
    p.failure,
  ]),
});

/** What each attempt cost in the end, added up. */
const spent = (recording: Recording) =>
  recording.attempts
    .map(({ timeline }) =>
      only(
        timeline.map((entry) => entry.event),
        "usage",
      ).at(-1),
    )
    .reduce((sum, usage) => sum + (usage?.totalMicroUsd ?? 0), 0);

describe.each(Object.entries(recordings))("the %s recording", (_name, recording) => {
  it("is a legal run, in order", () => {
    expect(finalState(recording)).not.toBeNull();
    expect(recording.run.map((event) => event.seq)).toEqual(recording.run.map((_, i) => i + 1));
    expect(new Set(recording.run.map((event) => event.runId)).size).toBe(1);
    const times = recording.run.map((event) => Date.parse(event.at));
    expect(times).toEqual(times.toSorted((a, b) => a - b));
  });

  it("tells the same story in the run's log and in each agent's own events", () => {
    const starts = only(recording.run, "attempt.started");
    expect(recording.attempts.map(({ attemptId, role }) => [attemptId, role])).toEqual(
      starts.map((event) => [event.attemptId, event.payload.role]),
    );
    for (const { attemptId, timeline } of recording.attempts) {
      const log = recording.run.filter((event) => event.attemptId === attemptId);
      expect(fromAgent(timeline.map((entry) => entry.event)), attemptId).toEqual(fromLog(log));
    }
  });

  it("plays every attempt to its recorded end, under the limits it had", async () => {
    const runner = new FakeAgentRunner(recording.attempts, { speed: "full" });
    for (const { attemptId, payload } of only(recording.run, "attempt.started")) {
      const work: AgentWork = {
        idempotencyKey: attemptId,
        role: payload.role,
        model: payload.model,
        instructions: "",
        acceptanceCriteria: [],
        references: [],
        editablePaths: [],
        limits: { microUsd: payload.reservedMicroUsd, minutes: payload.minutes },
      };
      const played: AgentEvent[] = [];
      const ref = await runner.start(work);
      for await (const event of runner.events(ref, 0)) played.push(event);

      const recorded = recording.attempts.find((attempt) => attempt.attemptId === attemptId);
      const expected = recorded?.timeline
        .map((entry) => entry.event)
        .filter((event) => event.type !== "steer_received")
        .map((event, i) => ({ ...event, seq: i + 1 }));
      expect(played, attemptId).toEqual(expected);
    }
  });
});

it("has a run that succeeds", () => {
  const recording = recordings.succeeds;
  expect(finalState(recording)).toEqual({ status: "pull_request_open" });
  expect(only(recording.run, "check.finished").map((e) => e.payload.result)).toEqual(["passed"]);
  expect(only(recording.run, "steer.delivered")).toHaveLength(1);
});

it("has a run that fails, first in its checks and then in its agent", () => {
  const recording = recordings.fails;
  expect(finalState(recording)).toEqual({ status: "paused", resumeTo: "running" });
  expect(only(recording.run, "check.finished").map((e) => e.payload.result)).toEqual(["failed"]);
  expect(only(recording.run, "attempt.finished").at(-1)?.payload.outcome).toBe("failed");
  expect(only(recording.run, "run.paused")[0]?.payload.reason).toBe("internal_error");
});

it("has a run that goes over budget and starts nothing new", () => {
  const recording = recordings.overBudget;
  const types = recording.run.map((event) => event.type);
  expect(finalState(recording)).toEqual({ status: "paused", resumeTo: "running" });
  expect(only(recording.run, "run.paused")[0]?.payload.reason).toBe("run_limit");

  const limit = only(recording.run, "run.approved")[0]?.payload.limits.microUsd;
  expect(spent(recording)).toBeGreaterThan(limit ?? Infinity);
  const afterWarning = types.slice(types.indexOf("budget.warned"));
  expect(afterWarning).not.toContain("attempt.started");
  expect(afterWarning).not.toContain("check.started");
  expect(only(recording.run, "attempt.finished").at(-1)?.payload.outcome).toBe("limit_reached");
});

it("has a real run that fixes a bug and passes its check", () => {
  const recording = recordings.realFix;
  expect(finalState(recording)).toEqual({ status: "pull_request_open" });
  expect(only(recording.run, "check.finished").map((e) => e.payload.result)).toEqual(["passed"]);
  expect(findPrivate(recording, [])).toEqual([]);
});
