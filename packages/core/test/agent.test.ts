import { describe, expect, it } from "vitest";

import { agentEventSchema, type AgentEvent } from "@artisan/core";

const examples: AgentEvent[] = [
  { seq: 1, type: "text", text: "Reading the tests." },
  { seq: 2, type: "action_started", actionId: "a", kind: "edit", summary: "Edit src/a.ts" },
  { seq: 3, type: "action_finished", actionId: "a", outcome: "ok" },
  { seq: 4, type: "steer_received", messageId: "message-1" },
  {
    seq: 5,
    type: "usage",
    totalMicroUsd: 1250,
    tokens: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
  },
  { seq: 6, type: "finished", outcome: "needs_input", question: "Which format?" },
  {
    seq: 7,
    type: "finished",
    outcome: "failed",
    failure: { code: "resume_failed", message: "The transcript could not be read" },
  },
];

// These come from inside a sandbox, so the control plane must check each one.
describe.each(examples)("agent event $type", (event) => {
  it("accepts a valid event and rejects a malformed one", () => {
    expect(agentEventSchema.parse(event)).toEqual(event);
    expect(agentEventSchema.safeParse({ ...event, extra: 1 }).success).toBe(false);
    expect(agentEventSchema.safeParse({ ...event, seq: 0 }).success).toBe(false);
  });
});

it("rejects an agent that needs input but asks nothing", () => {
  const event = { seq: 1, type: "finished", outcome: "needs_input" };
  expect(agentEventSchema.safeParse(event).success).toBe(false);
});

it("rejects an agent that failed without a reason, or gives one without failing", () => {
  const failure = { code: "other", message: "The runner crashed" };
  const accepts = (change: object) =>
    agentEventSchema.safeParse({ seq: 1, type: "finished", ...change }).success;
  expect(accepts({ outcome: "failed", failure })).toBe(true);
  expect(accepts({ outcome: "failed" })).toBe(false);
  expect(accepts({ outcome: "completed", failure })).toBe(false);
});
