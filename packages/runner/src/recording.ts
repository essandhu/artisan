import { agentEventSchema, agentRoleSchema, runEventSchema } from "@artisan/core";
import { z } from "zod";

/** One agent's own events, with the time of each since the agent started. */
export const recordedAttemptSchema = z.strictObject({
  attemptId: z.string().min(1),
  role: agentRoleSchema,
  timeline: z
    .array(z.strictObject({ atMs: z.int().nonnegative(), event: agentEventSchema }))
    .refine(
      (timeline) =>
        timeline.findIndex(({ event }) => event.type === "finished") === timeline.length - 1 &&
        timeline.length > 0,
      "must end with its only finished event",
    )
    .refine(
      (timeline) => timeline.every(({ event }, i) => event.seq === i + 1),
      "seq must count up from 1",
    )
    .refine(
      (timeline) => timeline.every(({ atMs }, i) => atMs >= (timeline[i - 1]?.atMs ?? 0)),
      "times must not go backwards",
    ),
});
export type RecordedAttempt = z.infer<typeof recordedAttemptSchema>;

/**
 * A run that can be played again without a model. `run` is its event log, which is what the live
 * view shows. `attempts` holds what each agent reported, which is what the fake agent plays.
 */
export const recordingSchema = z.strictObject({
  version: z.literal(1),
  title: z.string().min(1),
  run: z.array(runEventSchema).min(1),
  attempts: z.array(recordedAttemptSchema).min(1),
});
export type Recording = z.infer<typeof recordingSchema>;
