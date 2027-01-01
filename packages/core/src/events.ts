import { z } from "zod";

import {
  actionKindSchema,
  actionOutcomeSchema,
  agentRoleSchema,
  asksWhenInputNeeded,
  attemptFailureSchema,
  attemptOutcomeSchema,
  explainsFailure,
  FAILURE_RULE,
  QUESTION_RULE,
} from "./agent.ts";
import { runInputSchema } from "./input.ts";
import { lookupResultSchema, MAX_LOOKUP_QUESTION } from "./lookup.ts";
import { previewElementSchema } from "./preview-element.ts";
import {
  artifactRefSchema,
  commitSchema,
  count,
  fileChangeSchema,
  id,
  limitsSchema,
  microUsd,
  positive,
  text,
  tokenCountsSchema,
} from "./values.ts";

/** States in which work is under way, so the run can be paused and resumed. */
export const activeStatusSchema = z.enum(["drafting", "running", "checking"]);
export type ActiveStatus = z.infer<typeof activeStatusSchema>;

export const pauseReasonSchema = z.enum([
  "requested",
  "question",
  /** The brief cannot be drafted from what the run was given. */
  "inputs_unusable",
  "run_limit",
  "month_limit",
  "check_keeps_failing",
  "no_progress",
  "sandbox_lost",
  "service_unavailable",
  "pull_request_blocked",
  "internal_error",
]);
export type PauseReason = z.infer<typeof pauseReasonSchema>;

/**
 * Defines an event type and who may record it, in version 1 unless it says otherwise. To change a
 * payload once runs have been recorded, add a new version instead of editing the old one.
 */
const event = <
  const T extends string,
  const A extends "user" | "agent" | "system",
  P extends z.ZodType,
  const V extends number = 1,
>(
  type: T,
  recordedBy: A[],
  payload: P,
  version: V = 1 as V,
) =>
  z.strictObject({
    runId: id,
    actor: z.strictObject({ kind: z.literal(recordedBy), id }),
    taskId: z.exactOptional(id),
    attemptId: z.exactOptional(id),
    type: z.literal(type),
    version: z.literal(version),
    payload,
  });

const inTask = { taskId: id };
const inAttempt = { attemptId: id };
const note = z.strictObject({ note: z.exactOptional(text(5000)) });
const message = { messageId: id, text: text(20_000) };
const branch = text(255);
const durationMs = count;

/** An event before the log gives it a sequence number and a time. */
export const newRunEventSchema = z.discriminatedUnion("type", [
  // These move the run. See `applyRunEvent` for where each is allowed.
  event(
    "run.created",
    ["user"],
    z.strictObject({
      repoId: id,
      inputs: z.array(runInputSchema).min(1).max(50),
      limits: limitsSchema,
    }),
  ),
  event("run.brief_ready", ["system"], z.strictObject({ briefVersion: positive })),
  event(
    "run.approved",
    ["user"],
    z.strictObject({
      /** The version the person saw, so that approving a stale brief can be refused. */
      briefVersion: positive,
      limits: limitsSchema,
    }),
  ),
  event("run.checks_started", ["system"], z.strictObject({ commit: commitSchema })),
  event("run.sent_back", ["system"], z.strictObject({ checkId: id })),
  event(
    "run.paused",
    ["user", "system"],
    z.strictObject({
      reason: pauseReasonSchema,
      explanation: text(5000),
      resumeTo: activeStatusSchema,
      /**
       * How much of the run's limit is used up. It can be more than agents reported, because it also
       * counts what was measured outside their sandboxes, and requests with an unknown cost.
       */
      usedMicroUsd: z.exactOptional(microUsd),
      /** The most that the agent's next request could cost, if it did not fit in what was left. */
      neededMicroUsd: z.exactOptional(microUsd),
    }),
  ),
  event("run.resumed", ["user"], z.strictObject({ to: activeStatusSchema })),
  event("run.stopped", ["user"], note),
  event(
    "run.pull_request_opened",
    ["system"],
    z.strictObject({
      number: positive,
      url: text(2000).pipe(z.url({ protocol: /^https$/ })),
      branch,
      commit: commitSchema,
    }),
  ),

  // Requests and edits from a person.
  event("run.pause_requested", ["user"], note),
  event("run.stop_requested", ["user"], note),
  event("run.limits_changed", ["user"], z.strictObject({ limits: limitsSchema })),
  event(
    "brief.edited",
    ["user"],
    z
      .strictObject({ version: positive, replaces: positive })
      .refine((edit) => edit.version > edit.replaces, "version must be higher than replaces"),
  ),
  z.discriminatedUnion("version", [
    event("steer.sent", ["user"], z.strictObject(message)),
    /** One that was written on the preview, about an element there. */
    event("steer.sent", ["user"], z.strictObject({ ...message, element: previewElementSchema }), 2),
  ]),
  event("steer.delivered", ["system"], z.strictObject({ messageId: id })).extend(inAttempt),

  // Work.
  event("task.created", ["system"], z.strictObject({ title: text(500), branch })).extend(inTask),
  event(
    "attempt.started",
    ["system"],
    z.strictObject({
      role: agentRoleSchema,
      model: text(200),
      /** Held from the run's budget until `attempt.finished`. */
      reservedMicroUsd: microUsd,
      minutes: positive,
    }),
  ).extend(inAttempt),
  event(
    "attempt.finished",
    ["system"],
    z
      .strictObject({
        outcome: attemptOutcomeSchema,
        commit: z.exactOptional(commitSchema),
        transcript: z.exactOptional(artifactRefSchema),
        question: z.exactOptional(text(5000)),
        failure: z.exactOptional(attemptFailureSchema),
        /** How long the harness followed the agent, which leaves out time when it was down. */
        workedMs: z.exactOptional(durationMs),
      })
      .refine(asksWhenInputNeeded, QUESTION_RULE)
      .refine(explainsFailure, FAILURE_RULE),
  ).extend(inAttempt),
  event(
    "sandbox.created",
    ["system"],
    z.strictObject({
      sandboxId: id,
      provider: text(100),
      purpose: z.enum(["agent", "checks"]),
    }),
  ),
  event(
    "sandbox.ended",
    ["system"],
    z.strictObject({ sandboxId: id, reason: z.enum(["finished", "lost", "time_limit"]) }),
  ),
  event(
    "agent.action_started",
    ["agent"],
    z.strictObject({ actionId: id, kind: actionKindSchema, summary: text(500) }),
  ).extend(inAttempt),
  event(
    "agent.action_finished",
    ["agent"],
    z.strictObject({ actionId: id, outcome: actionOutcomeSchema, durationMs }),
  ).extend(inAttempt),
  /** An agent wants to know something from outside the repo. What was asked has no secrets left. */
  event(
    "lookup.asked",
    ["system"],
    z.strictObject({ lookupId: id, question: text(MAX_LOOKUP_QUESTION) }),
  ).extend(inAttempt),
  event(
    "lookup.finished",
    ["system"],
    z.strictObject({ lookupId: id, result: lookupResultSchema }),
  ).extend(inAttempt),
  event("file.changed", ["system"], fileChangeSchema).extend(inAttempt),
  event(
    "check.started",
    ["system"],
    z.strictObject({ checkId: id, command: text(5000), commit: commitSchema }),
  ),
  event(
    "check.finished",
    ["system"],
    z
      .strictObject({
        checkId: id,
        /** `could_not_run` means the harness or sandbox broke, not the code being checked. */
        result: z.enum(["passed", "failed", "could_not_run"]),
        /** Null when the command was killed or never ran. */
        exitCode: z.int().nullable(),
        durationMs,
        log: z.exactOptional(artifactRefSchema),
      })
      .refine(
        (check) => (check.result === "passed") === (check.exitCode === 0),
        "a check passes exactly when its command exits with 0",
      ),
  ),
  event("branch.pushed", ["system"], z.strictObject({ branch, commit: commitSchema })),

  // Money.
  event(
    "spend.recorded",
    ["system"],
    z.strictObject({
      /** The attempt's cost so far, so a repeated report cannot count twice. */
      totalMicroUsd: microUsd,
      tokens: tokenCountsSchema,
    }),
  ).extend(inAttempt),
  event(
    "budget.warned",
    ["system"],
    z.strictObject({
      scope: z.enum(["run", "month"]),
      spentMicroUsd: microUsd,
      limitMicroUsd: microUsd,
    }),
  ),
]);
export type NewRunEvent = z.infer<typeof newRunEventSchema>;
export type RunEventType = NewRunEvent["type"];

/** An event as stored in the log. `seq` increases by one within a run. */
export const runEventSchema = z.intersection(
  newRunEventSchema,
  z.strictObject({ seq: positive, at: z.iso.datetime() }),
);
export type RunEvent = z.infer<typeof runEventSchema>;
