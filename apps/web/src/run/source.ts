import type {
  AgentTextChunk,
  Brief,
  BriefEdit,
  Limits,
  MonthBudget,
  PreviewElement,
  PreviewState,
  RunEvent,
} from "@artisan/core";

/**
 * What a person can ask of a run. The ids are idempotency keys, so sending a command again does
 * nothing more.
 */
export type RunCommand =
  | { type: "approve"; key: string; briefVersion: number; limits: Limits }
  | { type: "edit_brief"; key: string; edit: BriefEdit }
  | { type: "steer"; messageId: string; text: string; element?: PreviewElement }
  | { type: "pause"; key: string }
  | { type: "stop"; key: string }
  | { type: "resume"; key: string }
  | { type: "change_limits"; key: string; limits: Limits }
  /** What all runs together may spend in a month. */
  | { type: "change_month_limit"; key: string; microUsd: number };

export interface BriefVersion {
  version: number;
  brief: Brief;
}

export interface RunFeed {
  events: RunEvent[];
  /** What agents wrote. They are not run events, and the view works without them. */
  texts: AgentTextChunk[];
  /** The time where the run is, which for a recording is not the time on the wall. */
  now: number;
  /** False while what is shown may be out of date. */
  isConnected: boolean;
}

/** Where the screen gets a run from: a recording or the API. */
export interface RunSource {
  /** Whether a person can approve the brief here. A recorded approval plays by itself. */
  readonly takesApproval: boolean;
  /** Returns the same object until something changes. */
  getFeed(): RunFeed;
  subscribe(onChange: () => void): () => void;
  /** Rejects with `CommandRefusedError` when the run cannot do it. */
  send(command: RunCommand): Promise<void>;
  /**
   * Gives the newest version of the brief. Rejects with `CommandRefusedError` when there never will
   * be one to show.
   */
  readBrief?(): Promise<BriefVersion>;
  /** What all runs together have used this month, and may use. */
  readMonth?(): Promise<MonthBudget>;
  /** Where an image or a file is that the run was given. */
  uploadUrl?(id: string): string;
  /** Starts the app that the agent at work is changing, and says where to see it. */
  openPreview?(): Promise<PreviewState>;
}

/** Its message is written for the person who sent the command. */
export class CommandRefusedError extends Error {
  override readonly name = "CommandRefusedError";
}
