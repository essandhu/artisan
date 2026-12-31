import type { NewRunEvent, RunEvent } from "@artisan/core";
import { recordings, type Recording } from "@artisan/runner";
import { describe, expect, it } from "vitest";

import { buildRunView, checksOf, type AgentText } from "../src/run/view.ts";

const textsOf = (recording: Recording): AgentText[] =>
  recording.attempts.flatMap(({ attemptId, timeline }) => {
    const start = recording.run.find(
      (event) => event.type === "attempt.started" && event.attemptId === attemptId,
    );
    return timeline.flatMap(({ atMs, event }) =>
      event.type === "text"
        ? [
            {
              attemptId,
              at: new Date(Date.parse(start?.at ?? "") + atMs).toISOString(),
              text: event.text,
            },
          ]
        : [],
    );
  });

const at = (recording: Recording, time: string) => {
  const now = Date.parse(`2026-12-30T${time}Z`);
  return buildRunView(
    recording.run.filter((event) => Date.parse(event.at) <= now),
    textsOf(recording).filter((text) => Date.parse(text.at) <= now),
    now,
  );
};

const phases = (view: ReturnType<typeof at>) =>
  view.segments.map((segment) => (segment.kind === "attempt" ? segment.phase : segment.kind));

describe("a run that is building", () => {
  const view = at(recordings.succeeds, "10:01:43");

  it("shows what happened so far, in order", () => {
    expect(view).toMatchObject({
      title: "Add CSV export to the orders page",
      status: "running",
      requested: null,
    });
    expect(phases(view)).toEqual(["brief", "wait", "build"]);
    expect(view.segments[1]).toMatchObject({ isOpen: false, endedBy: "approved" });
  });

  it("puts the agent's words and the person's message between its actions", () => {
    const build = view.segments.at(-1);
    const items = build?.kind === "attempt" ? build.items : [];
    expect(items.map((item) => item.kind)).toEqual([
      ...["text", "action", "action", "action", "action", "text", "message"],
      ...["text", "action", "action", "action", "action"],
    ]);
    expect(items.find((item) => item.kind === "message")).toMatchObject({ isDelivered: true });
    expect(items.at(-1)).toMatchObject({ summary: "pnpm test src/orders", isRunning: true });
  });

  it("adds up what it used", () => {
    expect(view.usage).toEqual({
      spentMicroUsd: 21_800 + 96_400,
      workedMs: 10_000 + 41_000,
      sandboxes: 2,
      limits: { microUsd: 1_000_000, minutes: 60, sandboxes: 3 },
    });
  });

  it("lists a file once, as what became of it", () => {
    expect(view.files).toEqual([
      { path: "src/orders/toCsv.test.ts", change: "added" },
      { path: "src/orders/toCsv.ts", change: "added" },
      { path: "src/orders/OrdersPage.tsx", change: "modified" },
    ]);
  });

  it("works without the agent's words", () => {
    const now = Date.parse("2026-12-30T10:01:43Z");
    const events = recordings.succeeds.run.filter((event) => Date.parse(event.at) <= now);
    const silent = buildRunView(events, [], now);
    expect(phases(silent)).toEqual(phases(view));
    expect(silent.usage).toEqual(view.usage);
  });
});

it("calls work after a failed check a fix", () => {
  const view = at(recordings.fails, "11:02:05");
  expect(phases(view)).toEqual(["brief", "wait", "build", "check", "fix"]);
  expect(checksOf(view)).toMatchObject([{ result: "failed", isSentBack: true, isOpen: false }]);
});

it("shows why a run paused, and that it waits", () => {
  const view = at(recordings.fails, "11:03:00");
  expect(view).toMatchObject({ status: "paused", pause: { reason: "internal_error" } });
  expect(view.segments.at(-1)).toMatchObject({ kind: "wait", for: "pause", isOpen: true });
  expect(view.segments.at(-2)).toMatchObject({ kind: "attempt", outcome: "failed" });
});

it("shows the pull request", () => {
  const view = at(recordings.succeeds, "10:02:17");
  expect(view).toMatchObject({ status: "pull_request_open", pullRequest: { number: 12 } });
  expect(checksOf(view)).toMatchObject([{ result: "passed" }]);
});

it("has a title before there is a task", () => {
  expect(at(recordings.succeeds, "10:00:05").title).toBe(
    "Let people download the orders table as a CSV file.",
  );
  expect(at(recordings.fails, "11:00:05").title).toBe("Issue #8 in acme/sample-app");
});

const start = recordings.succeeds.run.slice(0, 16);
const log = (...added: Partial<NewRunEvent>[]): RunEvent[] => [
  ...start,
  ...added.map(
    (event, i) =>
      ({
        ...{ runId: "recorded-succeeds", version: 1, actor: { kind: "system", id: "workflow" } },
        ...{ attemptId: "attempt-2", seq: start.length + i + 1, at: "2026-12-30T10:01:10.000Z" },
        ...event,
      }) as RunEvent,
  ),
];
const now = Date.parse("2026-12-30T10:01:20Z");

it.each([
  [["added", "deleted"], []],
  [["modified", "deleted"], ["deleted"]],
  [["deleted", "added"], ["modified"]],
  [["added", "modified"], ["added"]],
] as const)("sums up a file that was %s", (changes, expected) => {
  const events = log(
    ...changes.map(
      (change) => ({ type: "file.changed", payload: { path: "a.ts", change } }) as const,
    ),
  );
  expect(buildRunView(events, [], now).files.map((file) => file.change)).toEqual(expected);
});

it("does not leave an action running when its agent has ended", () => {
  const events = log(
    {
      type: "agent.action_started",
      actor: { kind: "agent", id: "attempt-2" },
      payload: { actionId: "a", kind: "command", summary: "pnpm test" },
    },
    { type: "attempt.finished", payload: { outcome: "interrupted", workedMs: 5000 } },
  );
  const view = buildRunView(events, [], now);
  const last = view.segments.at(-1);
  expect(last?.kind === "attempt" && last.items).toMatchObject([
    { isRunning: false, outcome: null },
  ]);
  expect(view.usage.workedMs).toBe(10_000 + 5000);
});
