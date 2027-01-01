import { z } from "zod";

import type { SandboxRef } from "./sandbox.ts";
import {
  artifactRefSchema,
  id,
  microUsd,
  positive,
  text,
  tokenCountsSchema,
  type ArtifactRef,
  type TranscriptRef,
} from "./values.ts";

/** Which agent runs. Its events come from inside a sandbox, so they are untrusted. */
export interface AgentRunner {
  /** A retry with the same key returns the same agent. */
  start(work: AgentWork, sandbox: SandboxRef): Promise<AgentRef>;
  /** Returns the agent that was started with this key, or null if there is none. */
  find(idempotencyKey: string, sandbox: SandboxRef): Promise<AgentRef | null>;
  /** Streams events after `afterSeq`, ending with `finished`. Check each with `agentEventSchema`. */
  events(ref: AgentRef, afterSeq: number): AsyncIterable<AgentEvent>;
  /** Delivers a message once, however often the same id is sent. */
  steer(ref: AgentRef, message: SteerMessage): Promise<void>;
  /** Does nothing if the agent has already finished. */
  stop(ref: AgentRef, reason: StopReason): Promise<void>;
}

/** Keeps what agents said and did outside their sandboxes, so that a later agent can go on from it. */
export interface TranscriptStore {
  /**
   * Keeps the transcript of the agent with this idempotency key, and returns where it is. The first
   * one saved for a key stays. Returns null if it cannot be kept.
   */
  save(idempotencyKey: string, content: Uint8Array): Promise<TranscriptRef | null>;
  /** Returns null unless this agent may go on from that transcript, which has to be of its own run. */
  load(idempotencyKey: string, ref: TranscriptRef): Promise<Uint8Array | null>;
}

export const agentRoleSchema = z.enum([
  "brief-writer",
  "planner",
  "test-author",
  "implementer",
  "reviewer",
]);
export type AgentRole = z.infer<typeof agentRoleSchema>;

export interface AgentWork {
  idempotencyKey: string;
  role: AgentRole;
  model: string;
  instructions: string;
  acceptanceCriteria: Criterion[];
  references: ArtifactRef[];
  editablePaths: string[];
  resumeFrom?: TranscriptRef;
  limits: { microUsd: number; minutes: number };
}

export interface Criterion {
  id: string;
  text: string;
}

export interface AgentRef {
  runner: string;
  id: string;
}

export interface SteerMessage {
  id: string;
  text: string;
}

export type StopReason = "pause" | "stop" | "limit_reached";

export const actionKindSchema = z.enum(["read", "edit", "command", "search", "other"]);
export type ActionKind = z.infer<typeof actionKindSchema>;

export const actionOutcomeSchema = z.enum(["ok", "error"]);

export const attemptOutcomeSchema = z.enum([
  "completed",
  "needs_input",
  "limit_reached",
  "interrupted",
  "failed",
]);
export type AttemptOutcome = z.infer<typeof attemptOutcomeSchema>;

/** An attempt asks a question exactly when it needs input. */
export const asksWhenInputNeeded = (value: {
  outcome: AttemptOutcome;
  question?: string;
}): boolean => (value.outcome === "needs_input") === (value.question !== undefined);
export const QUESTION_RULE = "a question is required exactly when the outcome is needs_input";

/** Why an attempt failed. The code decides how the harness recovers, and the message is for people. */
export const attemptFailureSchema = z.strictObject({
  /**
   * `model_unavailable` means a retry may work once the model API is back. `resume_failed` means
   * the transcript in `resumeFrom` cannot be used, so a fresh agent is needed.
   */
  code: z.enum(["model_unavailable", "resume_failed", "other"]),
  message: text(2000),
});
export type AttemptFailure = z.infer<typeof attemptFailureSchema>;

/** An attempt gives a reason exactly when it failed. */
export const explainsFailure = (value: {
  outcome: AttemptOutcome;
  failure?: AttemptFailure;
}): boolean => (value.outcome === "failed") === (value.failure !== undefined);
export const FAILURE_RULE = "a failure is required exactly when the outcome is failed";

const seq = positive;

export const agentEventSchema = z.discriminatedUnion("type", [
  /**
   * The next piece of what the agent writes. A piece may end anywhere, even within a word, so those
   * that follow each other are read as one text. Only the start of an action, or the end of the
   * agent, ends that text. A line is stored and shown once it is whole, so end each message with a
   * new line, and report an action only after all of the text before it.
   */
  z.strictObject({ seq, type: z.literal("text"), text: text(20_000) }),
  z.strictObject({
    seq,
    type: z.literal("action_started"),
    actionId: id,
    kind: actionKindSchema,
    summary: text(500),
  }),
  z.strictObject({
    seq,
    type: z.literal("action_finished"),
    actionId: id,
    outcome: actionOutcomeSchema,
  }),
  z.strictObject({ seq, type: z.literal("steer_received"), messageId: id }),
  z.strictObject({
    seq,
    type: z.literal("usage"),
    /** The attempt's cost so far, not the increase since the last report. */
    totalMicroUsd: microUsd,
    tokens: tokenCountsSchema,
  }),
  z
    .strictObject({
      seq,
      type: z.literal("finished"),
      outcome: attemptOutcomeSchema,
      transcript: z.exactOptional(artifactRefSchema),
      question: z.exactOptional(text(5000)),
      failure: z.exactOptional(attemptFailureSchema),
    })
    .refine(asksWhenInputNeeded, QUESTION_RULE)
    .refine(explainsFailure, FAILURE_RULE),
]);
export type AgentEvent = z.infer<typeof agentEventSchema>;

export const MAX_TEXT_CHUNK = 2000;

/**
 * Some of what an agent wrote, as it is stored and sent to the browser. It is not a run event, but
 * it has a place among them: after the event `afterSeq`, and after the chunks with a lower `part`
 * there. Go by that and not by `at`, because two things can happen in one millisecond.
 */
export const agentTextChunkSchema = z.strictObject({
  attemptId: id,
  afterSeq: positive,
  part: positive,
  at: z.iso.datetime(),
  text: text(MAX_TEXT_CHUNK),
});
export type AgentTextChunk = z.infer<typeof agentTextChunkSchema>;
