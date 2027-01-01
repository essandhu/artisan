import type { AgentTextChunk, LookupResult, NewRunEvent, RunEvent, RunInput } from "@artisan/core";
import { recordings, type Recording } from "@artisan/runner";
import { describe, expect, it } from "vitest";

import { buildRunView, checksOf } from "../src/run/view.ts";
import { detailOf } from "../src/run/words.ts";

const textsOf = (recording: Recording): AgentTextChunk[] =>
  recording.attempts.flatMap(({ attemptId, timeline }) => {
    const start = recording.run.find(
      (event) => event.type === "attempt.started" && event.attemptId === attemptId,
    );
    return timeline.flatMap(({ atMs, event }) => {
      if (event.type !== "text") return [];
      const at = new Date(Date.parse(start?.at ?? "") + atMs).toISOString();
      const afterSeq = recording.run.filter((other) => other.at < at).length;
      return [{ attemptId, afterSeq, part: 1, at, text: event.text }];
    });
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
      estimateMicroUsd: 0,
      // Drafting the brief took 10 seconds more, and does not count.
      workedMs: 41_000,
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

it("takes its first title from what was typed, and keeps it short", () => {
  const [created] = recordings.succeeds.run;
  if (created?.type !== "run.created") throw new Error("A run starts with run.created");
  const titleOf = (...inputs: RunInput[]) => {
    const first = { ...created, payload: { ...created.payload, inputs }, seq: 1 } as RunEvent;
    return buildRunView([first], [], 0).title;
  };
  const image = { kind: "image", artifact: { id: "i", mediaType: "image/png" } } as const;
  expect(titleOf(image, { kind: "text", text: "\n Add search \nAbove the list." })).toBe(
    "Add search",
  );
  expect(titleOf({ kind: "text", text: "x".repeat(500) })).toBe(`${"x".repeat(119)}…`);
  expect(titleOf(image, { kind: "github-issue", repo: "a/b", number: 4 })).toBe("Issue #4 in a/b");
  expect(titleOf(image)).toBe("New run");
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

describe("something that was looked up", () => {
  const asked = {
    type: "lookup.asked",
    payload: { lookupId: "l", question: "Why?" },
  } as const;
  const itemsOf = (...added: Partial<NewRunEvent>[]) => {
    const view = buildRunView(log(...added), [], now);
    const last = view.segments.at(-1);
    return { view, items: last?.kind === "attempt" ? last.items : [] };
  };

  it("is shown while the reader is at work, and then with its result", () => {
    const { view, items } = itemsOf(asked);
    expect(items).toMatchObject([
      { kind: "lookup", question: "Why?", isRunning: true, result: null },
    ]);
    expect(detailOf(view).text).toBe("Looking something up on the web");
    const result: LookupResult = { outcome: "not_found", pages: [], microUsd: 1 };
    const done = itemsOf(asked, { type: "lookup.finished", payload: { lookupId: "l", result } });
    expect(done.items).toMatchObject([{ isRunning: false, result }]);
  });

  it("goes on beside another action, until after longer than one can take", () => {
    const action = {
      type: "agent.action_started",
      actor: { kind: "agent", id: "attempt-2" },
      payload: { actionId: "a", kind: "command", summary: "pnpm test" },
    } as const;
    const { view, items } = itemsOf(asked, action);
    // The agent may have asked for both at once, or have gone on without an answer.
    expect(items).toMatchObject([{ isRunning: true, result: null }, {}]);
    expect(detailOf(view).text).toBe("pnpm test");
    const ended = {
      type: "agent.action_finished",
      actor: action.actor,
      payload: { actionId: "a", outcome: "ok", durationMs: 5 },
    } as const;
    expect(detailOf(itemsOf(asked, action, ended).view).text).toBe(
      "Looking something up on the web",
    );
    // A late answer still shows.
    const result: LookupResult = { outcome: "not_found", pages: [], microUsd: 1 };
    const late = { type: "lookup.finished", payload: { lookupId: "l", result } } as const;
    expect(itemsOf(asked, action, late).items).toMatchObject([{ result }, {}]);

    // Not an estimate yet, because the answer may still come.
    expect(items).toMatchObject([{ estimateMicroUsd: null }, {}]);

    const later = buildRunView(log(asked), [], now + 2 * 60_000);
    expect(detailOf(later).text).toBe("The agent is thinking");
    expect(later.segments.at(-1)).toMatchObject({ items: [{ isRunning: false }] });
  });

  it("says how much of what counts is an estimate", () => {
    const known: LookupResult = { outcome: "not_found", pages: [], microUsd: 31_000 };
    const guess: LookupResult = { ...known, microUsd: 150_000, isEstimate: true };
    const finished = (result: LookupResult) =>
      ({ type: "lookup.finished", payload: { lookupId: "l", result } }) as const;
    expect(itemsOf(asked, finished(known)).view.usage.estimateMicroUsd).toBe(0);
    const { view, items } = itemsOf(asked, finished(guess));
    expect(view.usage.estimateMicroUsd).toBe(150_000);
    expect(items).toMatchObject([{ estimateMicroUsd: 150_000 }]);
    // No answer came, so what was held for it still counts.
    expect(itemsOf(asked).view.usage.estimateMicroUsd).toBe(0);
    const lost = buildRunView(log(asked), [], now + 2 * 60_000);
    expect(lost.usage.estimateMicroUsd).toBe(150_000);
  });

  it("does not go on once its agent has ended", () => {
    const end = { type: "attempt.finished", payload: { outcome: "interrupted" } } as const;
    expect(itemsOf(asked, end).items).toMatchObject([{ isRunning: false, result: null }]);
  });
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
  expect(view.usage.workedMs).toBe(5000);
});

describe("what an agent wrote", () => {
  const at = "2026-12-30T10:01:10.000Z";
  const action = (actionId: string) =>
    ({
      type: "agent.action_started",
      actor: { kind: "agent", id: "attempt-2" },
      payload: { actionId, kind: "command", summary: actionId },
    }) as const;
  const chunk = (afterSeq: number, part: number, text: string): AgentTextChunk => ({
    ...{ attemptId: "attempt-2", at, afterSeq, part, text },
  });
  const itemsOf = (events: RunEvent[], texts: AgentTextChunk[]) => {
    const last = buildRunView(events, texts, now).segments.at(-1);
    return last?.kind === "attempt"
      ? last.items.map((item) =>
          item.kind === "action" ? item.summary : item.kind === "text" ? item.text : item.kind,
        )
      : [];
  };

  it("goes by its place among the events, even in the same millisecond", () => {
    const seq = start.length;
    const events = log(action("one"), action("two"));
    expect(itemsOf(events, [chunk(seq, 1, "Before.\n"), chunk(seq + 1, 1, "Between.\n")])).toEqual([
      "Before.\n",
      "one",
      "Between.\n",
      "two",
    ]);
  });

  it("is one text until an action starts, whatever was recorded meanwhile", () => {
    const seq = start.length;
    const tokens = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
    const events = log(
      { type: "spend.recorded", payload: { totalMicroUsd: 1, tokens } },
      action("one"),
    );
    const texts = [
      ...[chunk(seq, 1, "First line.\n"), chunk(seq, 2, "Second line.\n")],
      ...[chunk(seq + 1, 1, "Third line.\n"), chunk(seq + 2, 1, "After.\n")],
    ];
    expect(itemsOf(events, texts)).toEqual([
      "First line.\nSecond line.\nThird line.\n",
      "one",
      "After.\n",
    ]);
  });
});

it("names the newest brief, which is the one to approve", () => {
  const ready = recordings.succeeds.run.findIndex(({ type }) => type === "run.brief_ready");
  const drafted = recordings.succeeds.run.slice(0, ready + 1);
  expect(buildRunView(drafted, [], now).briefVersion).toBe(1);
  const edit = {
    ...{ type: "brief.edited", version: 1, runId: "recorded-succeeds" },
    ...{ actor: { kind: "user", id: "sam" }, payload: { version: 2, replaces: 1 } },
    ...{ seq: drafted.length + 1, at: "2026-12-30T10:00:20.000Z" },
  } as RunEvent;
  expect(buildRunView([...drafted, edit], [], now).briefVersion).toBe(2);
});
