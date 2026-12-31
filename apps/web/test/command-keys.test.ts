import type { RunEvent } from "@artisan/core";
import { expect, it } from "vitest";

import { CommandKeys, type Ask } from "../src/run/command-keys.ts";

const log = (...types: RunEvent["type"][]) =>
  types.map((type, i) => ({ type, seq: i + 1 }) as RunEvent);
const keyOf = (keys: CommandKeys, ask: Ask, events: RunEvent[]) => {
  const command = keys.addTo(ask, events);
  return command.type === "steer" ? command.messageId : command.key;
};
const limitsOf = (microUsd: number): Ask => ({
  type: "change_limits",
  limits: { microUsd, minutes: 1, sandboxes: 1 },
});

it("keeps a command's key until the run moves", () => {
  const keys = new CommandKeys();
  const running = log("run.created", "run.approved");
  const first = keyOf(keys, { type: "pause" }, running);
  // The agent's work goes on meanwhile.
  const working = log("run.created", "run.approved", "attempt.started");
  expect(keyOf(keys, { type: "pause" }, working)).toBe(first);
  expect(keyOf(keys, { type: "stop" }, working)).not.toBe(first);
  const resumed = log("run.created", "run.approved", "run.paused", "run.resumed");
  expect(keyOf(keys, { type: "pause" }, resumed)).not.toBe(first);
});

it("lets limits go back to what they were before", () => {
  const keys = new CommandKeys();
  const used = [
    keyOf(keys, limitsOf(2), log("run.created")),
    keyOf(keys, limitsOf(3), log("run.created", "run.limits_changed")),
    keyOf(keys, limitsOf(2), log("run.created", "run.limits_changed", "run.limits_changed")),
  ];
  expect(new Set(used).size).toBe(3);
});

it("lets limits go back even when the page has not heard of the change", () => {
  const keys = new CommandKeys();
  const events = log("run.created");
  const [first, , third] = [2, 3, 2].map((amount) => keyOf(keys, limitsOf(amount), events));
  expect(third).not.toBe(first);
  // Trying the last one again is still a repeat.
  expect(keyOf(keys, limitsOf(2), events)).toBe(third);
});

it("takes resuming twice as one command, even when it also changed the limits", () => {
  const keys = new CommandKeys();
  const paused = log("run.created", "run.paused");
  const changed = log("run.created", "run.paused", "run.limits_changed");
  expect(keyOf(keys, { type: "resume" }, changed)).toBe(keyOf(keys, { type: "resume" }, paused));
});
