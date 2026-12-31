import type { Limits, RunEvent } from "@artisan/core";

import type { AgentText } from "./view.ts";

/**
 * What a person can ask of a run. The ids are idempotency keys, so sending a command again does
 * nothing more.
 */
export type RunCommand =
  | { type: "steer"; messageId: string; text: string }
  | { type: "pause"; key: string }
  | { type: "stop"; key: string }
  | { type: "resume"; key: string }
  | { type: "change_limits"; key: string; limits: Limits };

export interface RunFeed {
  events: RunEvent[];
  texts: AgentText[];
  /** The time where the run is, which for a recording is not the time on the wall. */
  now: number;
}

/** Where the screen gets a run from: a recording now, and the API later. */
export interface RunSource {
  /** Returns the same object until something changes. */
  getFeed(): RunFeed;
  subscribe(onChange: () => void): () => void;
  /** Rejects with `CommandRefusedError` when the run cannot do it. */
  send(command: RunCommand): Promise<void>;
}

/** Its message is written for the person who sent the command. */
export class CommandRefusedError extends Error {
  override readonly name = "CommandRefusedError";
}
