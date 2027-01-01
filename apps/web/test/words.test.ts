import { pauseReasonSchema, type PauseReason } from "@artisan/core";
import { recordings, type Recording } from "@artisan/runner";
import { describe, expect, it } from "vitest";

import { buildRunView, type Message, type RunView, type Wait } from "../src/run/view.ts";
import {
  captionOf,
  detailOf,
  formatDuration,
  headlineOf,
  needsOf,
  parseMoney,
  pauseAskOf,
  phasesAhead,
  problemWith,
  problemWithMonth,
} from "../src/run/words.ts";

const at = (recording: Recording, time: string): RunView => {
  const now = Date.parse(`2026-12-30T${time}Z`);
  return buildRunView(
    recording.run.filter((event) => Date.parse(event.at) <= now),
    [],
    now,
  );
};
const { succeeds, fails, overBudget } = recordings;

it.each([
  [succeeds, "10:00:01", "Writing the brief", "Getting ready"],
  [succeeds, "10:00:04", "Writing the brief", "The agent is thinking"],
  [succeeds, "10:00:30", "Waiting for approval", "The brief is ready."],
  [succeeds, "10:01:43", "Building", "pnpm test src/orders"],
  [succeeds, "10:01:58", "Checking the work", "pnpm check"],
  [succeeds, "10:02:14", "Opening the pull request", "Getting ready"],
  [succeeds, "10:02:17", "Pull request #12 is open", "ready for your review"],
  [fails, "11:02:05", "Fixing a failed check", ""],
  [fails, "11:02:10", "The agent stopped early", "Nothing is running"],
  [overBudget, "12:01:45", "Paused at its budget", "Nothing is running"],
])("says what is happening (%#)", (recording, time, headline, detail) => {
  const view = at(recording, time);
  expect(headlineOf(view)).toBe(headline);
  expect(detailOf(view).text).toContain(detail);
});

it("sums up the work in a sentence", () => {
  expect(captionOf(at(succeeds, "10:00:01"))).toBe("The agent hasn’t done anything yet.");
  expect(captionOf(at(succeeds, "10:00:07"))).toBe("So far, the agent looked things up once.");
  expect(captionOf(at(succeeds, "10:01:43"))).toBe(
    "So far, the agent looked things up 4 times, made 4 edits and ran 2 commands.",
  );
  expect(captionOf(at(succeeds, "10:02:17"))).toMatch(/^In all, /);
});

it("says what is still to come", () => {
  expect(phasesAhead(at(succeeds, "10:00:30"))).toEqual(["Build", "Checks", "Pull request"]);
  expect(phasesAhead(at(succeeds, "10:01:43"))).toEqual(["Checks", "Pull request"]);
  expect(phasesAhead(at(succeeds, "10:01:58"))).toEqual(["Pull request"]);
  expect(phasesAhead(at(succeeds, "10:02:17"))).toEqual([]);
  expect(phasesAhead(at(fails, "11:02:05"))).toEqual(["Checks", "Pull request"]);
});

describe("a paused run", () => {
  it("asks for a bigger budget when the money ran out", () => {
    const view = at(overBudget, "12:01:45");
    const ask = pauseAskOf(view);
    expect(ask).toMatchObject({
      title: "Keep going with a bigger budget?",
      limits: { ...view.usage.limits, microUsd: 400_000 },
      action: "Continue",
    });
    expect(ask?.limits && problemWith(ask.limits, view.usage, needsOf("agent"))).toBeNull();
    expect(problemWith(view.usage.limits, view.usage, needsOf("agent"))).toMatch(
      /^Enter a budget of at least \$0\./,
    );
  });

  it("asks for a bigger budget when the harness measured more than the agent reported", () => {
    const { run } = overBudget;
    const measured = run.map((event) =>
      event.type === "spend.recorded"
        ? { ...event, payload: { ...event.payload, totalMicroUsd: 0 } }
        : event.type === "run.paused"
          ? { ...event, payload: { ...event.payload, usedMicroUsd: 990_000 } }
          : event,
    );
    const limits = { microUsd: 1_000_000, minutes: 60, sandboxes: 8 };
    const view = buildRunView(measured, [], Date.parse("2026-12-30T12:01:45Z"));
    const usage = { ...view.usage, limits };
    const ask = pauseAskOf({ ...view, usage });
    expect(usage.spentMicroUsd).toBe(990_000);
    expect(ask?.shortfall.money).toBe(true);
    expect(ask?.limits?.microUsd).toBe(2_000_000);
    expect(problemWith(limits, usage, needsOf("agent"))).toBe("Enter a budget of at least $1.04.");
  });

  it("asks for enough to pay for the request that was refused", () => {
    const view = at(overBudget, "12:01:45");
    const { pause } = view;
    if (!pause) throw new Error("The run is not paused");
    const usage = {
      ...{ ...view.usage, spentMicroUsd: 650_000 },
      limits: { ...view.usage.limits, microUsd: 1_000_000 },
    };
    const refused = { ...view, usage, pause: { ...pause, neededMicroUsd: 360_000 } };
    expect(pauseAskOf(refused)).toMatchObject({
      title: "Keep going with a bigger budget?",
      limits: { microUsd: 2_000_000 },
      shortfall: { money: true },
    });
    const tooLow = { ...usage.limits, microUsd: 1_009_999 };
    const needs = needsOf("agent");
    expect(problemWith(tooLow, usage, needs)).toBeNull();
    expect(problemWith(tooLow, usage, needs, pauseAskOf(refused)?.neededMicroUsd)).toBe(
      "Enter a budget of at least $1.01.",
    );
    const month = { ...refused, pause: { ...refused.pause, reason: "month_limit" as const } };
    expect(pauseAskOf(month)).toMatchObject({
      title: "Raise both limits to continue",
      limits: { microUsd: 2_000_000 },
    });
    const spent = { spentMicroUsd: 24_000_000, heldMicroUsd: 995_000 };
    expect(pauseAskOf(month, { limitMicroUsd: 25_000_000, ...spent })).toMatchObject({
      title: "Raise both limits to continue",
      month: { suggested: 50_000_000, least: 25_360_000 },
    });
    expect(problemWithMonth(25_000_000, 25_360_000)).toBe(
      "Enter a monthly limit of at least $25.36.",
    );
    expect(problemWithMonth(25_360_000, 25_360_000)).toBeNull();
    expect(problemWithMonth(null, 1)).toContain("as an amount");
    const room = { limitMicroUsd: 50_000_000, ...spent };
    expect(pauseAskOf(month, room)).toMatchObject({
      title: "Keep going with a bigger budget?",
      month: null,
    });
    const raised = { ...month, usage: { ...usage, limits: { ...usage.limits, microUsd: 1e7 } } };
    expect(pauseAskOf(raised, room)).toMatchObject({
      title: "The monthly limit has room again",
      ...{ limits: null, month: null },
    });
    const enough = { ...usage, limits: { ...usage.limits, microUsd: 1_100_000 } };
    expect(pauseAskOf({ ...refused, usage: enough })).toMatchObject({ limits: null });
  });

  it("can check only the limits that someone changed", () => {
    const { usage } = at(succeeds, "10:01:58");
    const more = { ...usage.limits, microUsd: 2_000_000 };
    expect(problemWith(more, usage, needsOf("agent"))).toBe("Enter at least 4 sandboxes.");
    expect(problemWith(more, usage, "changed")).toBeNull();
    expect(problemWith({ ...more, sandboxes: 2 }, usage, "changed")).toBe(
      "Enter at least 4 sandboxes.",
    );
  });

  it("asks for a sandbox when that is all it is short of", () => {
    const view = at(fails, "11:02:10");
    const ask = pauseAskOf(view);
    expect(ask?.title).toBe("Try again with a new agent?");
    expect(ask?.explanation).toContain("one more sandbox than this run allows");
    expect(ask?.limits && problemWith(ask.limits, view.usage, needsOf("agent"))).toBeNull();
  });

  describe("that uses its last sandbox and money", () => {
    const paused = (time: string, resumeTo: "running" | "checking", isMessageWaiting = false) => {
      const view = at(succeeds, time);
      const limits = { ...view.usage.limits, microUsd: 160_000 };
      const message: Message = {
        kind: "message",
        id: "m",
        at: 0,
        text: "Hi",
        element: null,
        isDelivered: false,
      };
      const wait: Wait = {
        ...{ kind: "wait", for: "pause", id: "wait", from: 0, to: 0, isOpen: true, endedBy: null },
        messages: isMessageWaiting ? [message] : [],
      };
      return pauseAskOf({
        ...{ ...view, status: "paused", segments: [...view.segments, wait] },
        usage: { ...view.usage, limits },
        pause: { reason: "requested", explanation: "Why.", resumeTo },
      });
    };

    it("asks for nothing when the check has passed", () => {
      expect(paused("10:02:13", "checking")).toMatchObject({ limits: null, explanation: "Why." });
    });
    it("asks only for a sandbox when a check is next", () => {
      const needs = { money: false, time: false, sandboxes: true };
      expect(paused("10:01:55", "checking")?.shortfall).toEqual(needs);
    });
    it("asks for both when a message is waiting for an agent", () => {
      const needs = { money: true, time: false, sandboxes: true };
      expect(paused("10:02:13", "checking", true)?.shortfall).toEqual(needs);
    });
  });

  it("asks for no more when an agent changed nothing after the check had passed", () => {
    const view = at(succeeds, "10:02:13");
    const last = view.segments.findLast((segment) => segment.kind === "attempt");
    if (last?.kind !== "attempt") throw new Error("The recording has no attempt");
    const limits = { ...view.usage.limits, sandboxes: view.usage.sandboxes };
    const askAfter = (commit: string | null) =>
      pauseAskOf({
        ...{ ...view, status: "paused", usage: { ...view.usage, limits } },
        segments: [...view.segments, { ...last, id: "answers", commit }],
        pause: { reason: "pull_request_blocked", explanation: "Why.", resumeTo: "checking" },
      });
    expect(askAfter(null)?.limits).toBeNull();
    // New work still needs a check, and so a sandbox.
    expect(askAfter("f".repeat(40))?.shortfall.sandboxes).toBe(true);
  });

  it("says what is left when only the pull request is missing", () => {
    const view = at(succeeds, "10:02:13");
    const titleFor = (reason: PauseReason) =>
      pauseAskOf({
        ...{ ...view, status: "paused" },
        pause: { reason, explanation: "Why.", resumeTo: "checking" },
      })?.title;
    expect(titleFor("pull_request_blocked")).toBe("Clear the way, then continue");
    expect(titleFor("service_unavailable")).toBe("Try to open the pull request again?");
  });

  it("has words for every reason, and asks for no limit it does not need", () => {
    const paused = at(overBudget, "12:01:45");
    const usage = {
      ...paused.usage,
      limits: { microUsd: 5_000_000, minutes: 60, sandboxes: 20 },
    };
    for (const reason of pauseReasonSchema.options satisfies PauseReason[]) {
      const view: RunView = {
        ...paused,
        usage,
        pause: { reason, explanation: "Why.", resumeTo: "running" },
      };
      expect(headlineOf(view)).toBeTruthy();
      expect(pauseAskOf(view)).toMatchObject({ explanation: "Why.", limits: null });
    }
  });
});

it.each([
  ["$0.40", 400_000],
  ["2", 2_000_000],
  [" $ 1.5 ", 1_500_000],
  ["", null],
  ["-1", null],
  ["1.234", null],
  ["lots", null],
])("reads %j as money", (typed, expected) => {
  expect(parseMoney(typed)).toBe(expected);
});

it.each([
  [400, "0s"],
  [59_400, "59s"],
  [59_600, "1m 00s"],
  [125_000, "2m 05s"],
  [3_720_000, "1h 02m"],
])("writes %i ms as %s", (ms, expected) => {
  expect(formatDuration(ms)).toBe(expected);
});
