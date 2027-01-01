import type { NewRunEvent } from "@artisan/core";

const commit = "a".repeat(40);
const limits = { microUsd: 1_000_000, minutes: 60, sandboxes: 3 };
const log = { id: "log-1", mediaType: "text/plain" };

const user = { runId: "run-1", version: 1, actor: { kind: "user", id: "erick" } } as const;
const system = { runId: "run-1", version: 1, actor: { kind: "system", id: "workflow" } } as const;
const agent = {
  runId: "run-1",
  version: 1,
  actor: { kind: "agent", id: "attempt-1" },
  taskId: "task-1",
  attemptId: "attempt-1",
} as const;
const inAttempt = { ...system, taskId: "task-1", attemptId: "attempt-1" };

/** One valid example of every event type. The type checker fails if one is missing. */
export const examples: { [T in NewRunEvent["type"]]: Extract<NewRunEvent, { type: T }> } = {
  "run.created": {
    ...user,
    type: "run.created",
    payload: { repoId: "repo-1", inputs: [{ kind: "text", text: "Add CSV export" }], limits },
  },
  "run.brief_ready": { ...system, type: "run.brief_ready", payload: { briefVersion: 1 } },
  "run.approved": { ...user, type: "run.approved", payload: { briefVersion: 1, limits } },
  "run.checks_started": { ...system, type: "run.checks_started", payload: { commit } },
  "run.sent_back": { ...system, type: "run.sent_back", payload: { checkId: "check-1" } },
  "run.paused": {
    ...system,
    type: "run.paused",
    payload: { reason: "run_limit", explanation: "The $1 limit is spent.", resumeTo: "running" },
  },
  "run.resumed": { ...user, type: "run.resumed", payload: { to: "running" } },
  "run.stopped": { ...user, type: "run.stopped", payload: { note: "Wrong approach" } },
  "run.pull_request_opened": {
    ...system,
    type: "run.pull_request_opened",
    payload: {
      number: 7,
      url: "https://github.com/acme/app/pull/7",
      branch: "artisan/run-1",
      commit,
    },
  },
  "run.pause_requested": { ...user, type: "run.pause_requested", payload: {} },
  "run.stop_requested": { ...user, type: "run.stop_requested", payload: {} },
  "run.limits_changed": { ...user, type: "run.limits_changed", payload: { limits } },
  "brief.edited": { ...user, type: "brief.edited", payload: { version: 2, replaces: 1 } },
  "steer.sent": {
    ...user,
    type: "steer.sent",
    payload: { messageId: "message-1", text: "Keep the old column order" },
  },
  "steer.delivered": {
    ...inAttempt,
    type: "steer.delivered",
    payload: { messageId: "message-1" },
  },
  "task.created": {
    ...system,
    taskId: "task-1",
    type: "task.created",
    payload: { title: "Add CSV export", branch: "artisan/run-1" },
  },
  "attempt.started": {
    ...inAttempt,
    type: "attempt.started",
    payload: { role: "implementer", model: "fake", reservedMicroUsd: 500_000, minutes: 30 },
  },
  "attempt.finished": {
    ...inAttempt,
    type: "attempt.finished",
    payload: { outcome: "completed", commit, transcript: log },
  },
  "sandbox.created": {
    ...inAttempt,
    type: "sandbox.created",
    payload: { sandboxId: "sandbox-1", provider: "fake", purpose: "agent" },
  },
  "sandbox.ended": {
    ...inAttempt,
    type: "sandbox.ended",
    payload: { sandboxId: "sandbox-1", reason: "finished" },
  },
  "agent.action_started": {
    ...agent,
    type: "agent.action_started",
    payload: { actionId: "action-1", kind: "command", summary: "pnpm test" },
  },
  "agent.action_finished": {
    ...agent,
    type: "agent.action_finished",
    payload: { actionId: "action-1", outcome: "ok", durationMs: 1200 },
  },
  "lookup.asked": {
    ...inAttempt,
    type: "lookup.asked",
    payload: { lookupId: "lookup-1", question: "How does CSV quoting work?" },
  },
  "lookup.finished": {
    ...inAttempt,
    type: "lookup.finished",
    payload: {
      lookupId: "lookup-1",
      result: {
        outcome: "answered",
        answer: "Quotes are doubled.",
        pages: [{ url: "https://docs.example.com/csv", title: "CSV" }],
        microUsd: 30_000,
      },
    },
  },
  "file.changed": {
    ...inAttempt,
    type: "file.changed",
    payload: { path: "src/export.ts", change: "added" },
  },
  "check.started": {
    ...system,
    type: "check.started",
    payload: { checkId: "check-1", command: "pnpm check", commit },
  },
  "check.finished": {
    ...system,
    type: "check.finished",
    payload: { checkId: "check-1", result: "failed", exitCode: 1, durationMs: 9000, log },
  },
  "branch.pushed": {
    ...system,
    type: "branch.pushed",
    payload: { branch: "artisan/run-1", commit },
  },
  "spend.recorded": {
    ...inAttempt,
    type: "spend.recorded",
    payload: {
      totalMicroUsd: 1250,
      tokens: { input: 100, output: 50, cacheRead: 60_000, cacheWrite: 0 },
    },
  },
  "budget.warned": {
    ...system,
    type: "budget.warned",
    payload: { scope: "run", spentMicroUsd: 800_000, limitMicroUsd: 1_000_000 },
  },
};
