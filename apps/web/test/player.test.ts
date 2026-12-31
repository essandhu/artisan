import { runEventSchema, type RunEvent } from "@artisan/core";
import { recordings, type Recording } from "@artisan/runner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { RecordingPlayer } from "../src/run/player.ts";
import { CommandRefusedError } from "../src/run/source.ts";
import { buildRunView, type RunView } from "../src/run/view.ts";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const play = (recording: Recording) => {
  const player = new RecordingPlayer(recording);
  const stopWatching = player.subscribe(() => undefined);
  const view = () => {
    const { events, texts, now } = player.getFeed();
    return buildRunView(events, texts, now);
  };
  const types = () => player.getFeed().events.map((event) => event.type);
  /** Plays until something is true, and fails if it never is. */
  const until = (isTrue: () => boolean) => {
    for (let i = 0; i < 3000 && !isTrue(); i += 1) vi.advanceTimersByTime(100);
    expect(isTrue()).toBe(true);
  };
  const actionUnderWay = (summary: string) => () =>
    view().segments.some(
      (segment) =>
        segment.kind === "attempt" &&
        segment.items.some(
          (item) => item.kind === "action" && item.isRunning && item.summary === summary,
        ),
    );
  return { player, view, types, until, actionUnderWay, stopWatching };
};

const moreSandboxes = { microUsd: 1_000_000, minutes: 60, sandboxes: 9 };

/** Every event must be one that the real log would accept. */
const expectLegalLog = (events: RunEvent[]) => {
  for (const event of events) expect(() => runEventSchema.parse(event)).not.toThrow();
  expect(events.map((event) => event.seq)).toEqual(events.map((_, i) => i + 1));
  const times = events.map((event) => Date.parse(event.at));
  expect(times).toEqual(times.toSorted((a, b) => a - b));
};

describe.each(Object.entries(recordings))("the %s recording", (_name, recording) => {
  it("plays every recorded event and word", () => {
    const { player } = play(recording);
    vi.advanceTimersByTime(300_000);
    expect(player.getFeed().events).toEqual(recording.run);
    const words = recording.attempts.flatMap(({ timeline }) =>
      timeline.flatMap(({ event }) => (event.type === "text" ? [event.text] : [])),
    );
    expect(player.getFeed().texts.map(({ text }) => text)).toEqual(words);
  });
});

it("plays at the recorded pace, but shortens the wait for approval", () => {
  const { player, types, until } = play(recordings.succeeds);
  vi.advanceTimersByTime(5900);
  expect(types()).not.toContain("agent.action_started");
  vi.advanceTimersByTime(200);
  expect(types()).toContain("agent.action_started");

  until(() => types().includes("run.brief_ready"));
  vi.advanceTimersByTime(2200);
  expect(types()).toContain("run.approved");
  expect(player.getFeed().events).toEqual(
    recordings.succeeds.run.slice(0, player.getFeed().events.length),
  );
});

it("shortens the wait for approval even if the limits change during it", async () => {
  const { player, view, until } = play(recordings.succeeds);
  until(() => view().status === "awaiting_approval");
  const limits = { microUsd: 3_000_000, minutes: 90, sandboxes: 9 };
  await player.send({ type: "change_limits", key: "1", limits });
  vi.advanceTimersByTime(2200);
  expect(view().status).toBe("running");
});

it("keeps the normal pace after the wait, even when a tick comes late", () => {
  const { player, view, until } = play(recordings.succeeds);
  until(() => view().status === "awaiting_approval");
  // A browser slows the timers of a hidden tab.
  vi.setSystemTime(Date.now() + 60_000);
  vi.advanceTimersByTime(100);
  expect(view().status).toBe("checking");
  const approved = player.getFeed().events.find((event) => event.type === "run.approved");
  const since = player.getFeed().now - Date.parse(approved?.at ?? "");
  expect(since).toBeGreaterThan(57_000);
  expect(since).toBeLessThan(59_000);
});

it("plays faster when asked", () => {
  const player = new RecordingPlayer(recordings.succeeds, { speed: 50 });
  player.subscribe(() => undefined);
  vi.advanceTimersByTime(4000);
  expect(player.getFeed().events).toHaveLength(recordings.succeeds.run.length);
});

it("does nothing while nobody watches", () => {
  const { player, stopWatching } = play(recordings.succeeds);
  stopWatching();
  const before = player.getFeed();
  vi.advanceTimersByTime(60_000);
  expect(player.getFeed()).toBe(before);
});

it("plays again from the start", async () => {
  const { player } = play(recordings.succeeds);
  vi.advanceTimersByTime(20_000);
  await player.send({ type: "stop", key: "1" });
  vi.advanceTimersByTime(5000);
  player.restart();
  expect(player.getFeed().events).toEqual(recordings.succeeds.run.slice(0, 1));
  vi.advanceTimersByTime(300_000);
  expect(player.getFeed().events).toEqual(recordings.succeeds.run);
});

describe("stopping", () => {
  it("ends the agent before it records the stop, and then plays nothing", async () => {
    const { player, view, types, until, actionUnderWay } = play(recordings.succeeds);
    until(actionUnderWay("pnpm test src/orders"));
    await player.send({ type: "stop", key: "1" });
    expect(view()).toMatchObject({ status: "running", requested: "stop" });

    until(() => view().status === "stopped");
    expect(types().slice(-4)).toEqual([
      "run.stop_requested",
      "attempt.finished",
      "sandbox.ended",
      "run.stopped",
    ]);
    const { events } = player.getFeed();
    vi.advanceTimersByTime(300_000);
    expect(player.getFeed().events).toEqual(events);
    expectLegalLog(events);
  });

  it("ends a check that is under way", async () => {
    const { player, view, types, until } = play(recordings.succeeds);
    until(() => types().includes("check.started"));
    await player.send({ type: "stop", key: "1" });
    until(() => view().status === "stopped");
    expect(player.getFeed().events.find((event) => event.type === "check.finished")).toMatchObject({
      payload: { result: "could_not_run", exitCode: null },
    });
    expectLegalLog(player.getFeed().events);
  });

  it("stops a paused run and a waiting run at once", async () => {
    const paused = play(recordings.fails);
    paused.until(() => paused.view().status === "paused");
    await paused.player.send({ type: "stop", key: "1" });
    expect(paused.view().status).toBe("stopped");

    const waiting = play(recordings.fails);
    waiting.until(() => waiting.view().status === "awaiting_approval");
    await waiting.player.send({ type: "stop", key: "1" });
    expect(waiting.view().status).toBe("stopped");
  });

  it("replaces a pause that has not happened yet", async () => {
    const { player, view, until } = play(recordings.succeeds);
    vi.advanceTimersByTime(4000);
    await player.send({ type: "pause", key: "1" });
    await player.send({ type: "stop", key: "2" });
    until(() => view().status === "stopped");
    expect(view().segments.some((segment) => segment.kind === "wait")).toBe(false);
    expectLegalLog(player.getFeed().events);
  });
});

describe("pausing", () => {
  it.each([
    ["drafting", (types: string[]) => types.includes("agent.action_started")],
    ["building", (types: string[]) => types.includes("file.changed")],
    [
      "between steps",
      (types: string[]) => types.at(-1) === "attempt.finished" && types.includes("run.approved"),
    ],
    ["checking", (types: string[]) => types.includes("check.started")],
  ])("while %s, holds the run until it is resumed, then finishes it", async (_when, isThen) => {
    const { player, view, types, until } = play(recordings.succeeds);
    const step = () => isThen(types());
    until(step);
    await player.send({ type: "pause", key: "1" });
    until(() => view().status === "paused");
    const { length } = player.getFeed().events;
    vi.advanceTimersByTime(60_000);
    expect(player.getFeed().events).toHaveLength(length);

    await player.send({ type: "change_limits", key: "more", limits: moreSandboxes });
    await player.send({ type: "resume", key: "2" });
    until(() => view().status === "pull_request_open");
    expectLegalLog(player.getFeed().events);
    expect(view().files).toHaveLength(3);
    expect(view().usage.spentMicroUsd).toBe(156_500);
    expect(
      view().segments.filter((segment) => segment.isOpen),
      "nothing is left open",
    ).toEqual([]);
  });

  it("can be done twice in one attempt", async () => {
    const { player, view, until, actionUnderWay } = play(recordings.succeeds);
    await player.send({ type: "change_limits", key: "more", limits: moreSandboxes });
    until(actionUnderWay("Create src/orders/toCsv.test.ts"));
    await player.send({ type: "pause", key: "1" });
    until(() => view().status === "paused");
    await player.send({ type: "resume", key: "2" });
    until(actionUnderWay("Create src/orders/toCsv.ts"));
    await player.send({ type: "pause", key: "3" });
    until(() => view().status === "paused");
    await player.send({ type: "resume", key: "4" });
    until(() => view().status === "pull_request_open");
    expect(view().usage.spentMicroUsd).toBe(156_500);
    expectLegalLog(player.getFeed().events);
  });
});

describe("limits", () => {
  const paused = (view: RunView) => view.status === "paused";

  it("pause the run when a resumed agent has used the last sandbox", async () => {
    const { player, view, until, actionUnderWay } = play(recordings.succeeds);
    until(actionUnderWay("Create src/orders/toCsv.ts"));
    await player.send({ type: "pause", key: "1" });
    until(() => paused(view()));
    await player.send({ type: "resume", key: "2" });
    until(() => paused(view()));
    expect(view().usage.sandboxes).toBe(3);
    expect(view().pause).toMatchObject({
      reason: "run_limit",
      explanation: "The run has used its limit of 3 sandboxes. Raise the limit to continue.",
      resumeTo: "checking",
    });

    await player.send({ type: "change_limits", key: "3", limits: moreSandboxes });
    await player.send({ type: "resume", key: "4" });
    until(() => view().status === "pull_request_open");
    expectLegalLog(player.getFeed().events);
  });

  it("pause the run again if it is resumed without enough", async () => {
    const { player, view, types, until } = play(recordings.succeeds);
    until(() => types().includes("check.started"));
    await player.send({ type: "pause", key: "1" });
    until(() => paused(view()));
    await player.send({ type: "resume", key: "2" });
    expect(view()).toMatchObject({ status: "paused", pause: { reason: "run_limit" } });
    await player.send({ type: "change_limits", key: "3", limits: moreSandboxes });
    await player.send({ type: "resume", key: "4" });
    until(() => view().status === "pull_request_open");
    expectLegalLog(player.getFeed().events);
  });

  it("stop a new agent when the budget is lowered, but not one at work or a check", async () => {
    const { player, view, types, until, actionUnderWay } = play(recordings.fails);
    until(actionUnderWay("Count failed logins in src/auth/login.ts"));
    const limits = { ...view().usage.limits, microUsd: 60_000 };
    await player.send({ type: "change_limits", key: "1", limits });
    until(() => paused(view()));
    expect(types()).toContain("check.finished");
    expect(view().pause).toMatchObject({ reason: "run_limit", resumeTo: "running" });
    expect(view().pause?.explanation).toContain("$0.06 limit");
    expect(types().filter((type) => type === "attempt.started")).toHaveLength(2);
    expectLegalLog(player.getFeed().events);
  });

  it("do not start a sandbox again when only the pull request is left", async () => {
    const { player, view, types, until } = play(recordings.succeeds);
    until(() => types().includes("check.finished"));
    await player.send({ type: "pause", key: "1" });
    until(() => paused(view()));
    await player.send({ type: "resume", key: "2" });
    until(() => view().status === "pull_request_open");
    expect(view().usage.sandboxes).toBe(3);
    expectLegalLog(player.getFeed().events);
  });

  it("say that the recording ends when a raised budget no longer explains its pause", async () => {
    const { player, view, until, actionUnderWay } = play(recordings.overBudget);
    until(actionUnderWay("pnpm install"));
    await player.send({ type: "change_limits", key: "1", limits: moreSandboxes });
    until(() => paused(view()));
    expect(view().pause?.explanation).toBe(
      "The recorded run reached its limit here, so there is nothing more to play.",
    );
    expectLegalLog(player.getFeed().events);
  });
});

describe("messages", () => {
  it("reach the agent a moment later", async () => {
    const { player, view, until, actionUnderWay } = play(recordings.overBudget);
    const sent = () =>
      view()
        .segments.flatMap((segment) => (segment.kind === "attempt" ? segment.items : []))
        .find((item) => item.kind === "message");
    until(actionUnderWay("pnpm install"));
    await player.send({ type: "steer", messageId: "m", text: "Use day.js" });
    expect(sent()).toMatchObject({ text: "Use day.js", isDelivered: false });
    vi.advanceTimersByTime(1200);
    expect(sent()).toMatchObject({ isDelivered: true });
    expectLegalLog(player.getFeed().events);
  });

  it("wait for a paused run to resume", async () => {
    const { player, view, types, until, actionUnderWay } = play(recordings.overBudget);
    until(actionUnderWay("pnpm install"));
    await player.send({ type: "pause", key: "1" });
    until(() => view().status === "paused");
    await player.send({ type: "steer", messageId: "m", text: "Use day.js" });
    vi.advanceTimersByTime(5000);
    expect(types()).not.toContain("steer.delivered");
    await player.send({ type: "resume", key: "2" });
    vi.advanceTimersByTime(1200);
    expect(types()).toContain("steer.delivered");
    expectLegalLog(player.getFeed().events);
  });

  it("reach an agent that is about to finish", async () => {
    const { player, view, types, until } = play(recordings.overBudget);
    until(() => types().filter((type) => type === "agent.action_finished").length === 8);
    vi.advanceTimersByTime(500);
    await player.send({ type: "steer", messageId: "m", text: "Use day.js" });
    until(() => view().status === "paused");
    expect(types()).toContain("steer.delivered");
    expectLegalLog(player.getFeed().events);
  });

  it("are refused when no agent is left in the recording", async () => {
    const { player, view, until } = play(recordings.overBudget);
    until(() => view().status === "paused");
    await expect(player.send({ type: "steer", messageId: "m", text: "Hi" })).rejects.toThrow(
      "No agent works after this point",
    );
  });

  it("are refused when no agent could get them", async () => {
    const { player } = play(recordings.succeeds);
    await expect(player.send({ type: "steer", messageId: "m", text: "Hi" })).rejects.toThrow(
      CommandRefusedError,
    );
  });
});

it("does a command once, however often it is sent", async () => {
  const { player, types, until, actionUnderWay } = play(recordings.overBudget);
  until(actionUnderWay("pnpm install"));
  await player.send({ type: "steer", messageId: "m", text: "Use day.js" });
  await player.send({ type: "steer", messageId: "m", text: "Use day.js" });
  expect(types().filter((type) => type === "steer.sent")).toHaveLength(1);
});

it("keeps a limit that was changed before the recorded approval", async () => {
  const { player, view, until } = play(recordings.succeeds);
  const limits = { microUsd: 3_000_000, minutes: 90, sandboxes: 9 };
  await player.send({ type: "change_limits", key: "1", limits });
  until(() => view().status === "running");
  expect(view().usage.limits).toEqual(limits);
});

it("says so when there is nothing left to play", async () => {
  const { player, view, until } = play(recordings.overBudget);
  until(() => view().status === "paused");
  const { events } = player.getFeed();
  const limits = { ...view().usage.limits, microUsd: 400_000 };
  await expect(player.send({ type: "change_limits", key: "1", limits })).rejects.toThrow(
    "The recording ends here",
  );
  await expect(player.send({ type: "resume", key: "2" })).rejects.toThrow(
    "The recording ends here",
  );
  expect(player.getFeed().events).toBe(events);
});

it("refuses commands once the run has ended", async () => {
  const { player, view, until } = play(recordings.succeeds);
  until(() => view().status === "pull_request_open");
  await expect(player.send({ type: "stop", key: "1" })).rejects.toThrow("This run has ended.");
});
