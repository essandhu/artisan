import { z } from "zod";

import { briefEditSchema } from "./brief.ts";
import { activeStatusSchema } from "./events.ts";
import { runInputSchema } from "./input.ts";
import { newRepoSchema, repoSettingsSchema } from "./repo.ts";
import type { LookupScope } from "./lookup.ts";
import { previewElementSchema } from "./preview-element.ts";
import { id, limitsSchema, microUsd, positive, text, type Limits } from "./values.ts";

export const DEFAULT_API_PORT = 4000;

/** Eight sandboxes cover three rounds of building and checking, with two spare. */
export const DEFAULT_LIMITS: Limits = { microUsd: 1_000_000, minutes: 60, sandboxes: 8 };

/** A repo that a run can start in. */
export interface RepoSummary {
  id: string;
  owner: string;
  name: string;
  /** Where its agents may look things up on the web. Null when they may not. */
  lookups: LookupScope | null;
}

/**
 * Two names for one server on this machine. A browser opens at most six connections to one name, so
 * open streams must not share a name with the commands, or they could hold up a stop.
 */
export const apiAddresses = (port: number) => ({
  /** Where to send commands. */
  url: `http://127.0.0.1:${String(port)}`,
  /** Where to stream events from. */
  eventsUrl: `http://localhost:${String(port)}`,
});
export type ApiAddresses = ReturnType<typeof apiAddresses>;

/** How long a message to an agent can be, in characters. */
export const MAX_MESSAGE = 20_000;

/** What there is to see of a run's app right now. */
export type PreviewState =
  /** The repo's settings do not say how to start its app. */
  | { state: "none" }
  /** No agent is working, so there is no sandbox to run the app in. */
  | { state: "off" }
  | { state: "starting" }
  /** The app's command ended or could not start. It is tried again for as long as someone asks. */
  | { state: "failed" }
  /** The address stays the same for as long as the agent's sandbox and the control plane do. */
  | { state: "ready"; url: string };

/**
 * What the API takes with each command. Who sent it is not here, because the server decides that.
 * Nor are the run and the idempotency key, which are in the address and in a header.
 */
export const commandSchemas = {
  create: z.strictObject({
    repoId: id,
    inputs: z.array(runInputSchema).min(1).max(50),
    limits: z.exactOptional(limitsSchema),
  }),
  approve: z.strictObject({
    /** The version the person saw, so that approving a stale brief can be refused. */
    briefVersion: positive,
    limits: limitsSchema,
  }),
  /** Saves a new version of the brief. */
  brief: briefEditSchema,
  messages: z.strictObject({
    text: text(MAX_MESSAGE),
    /** What it is about, when it was written on the preview. */
    element: z.exactOptional(previewElementSchema),
  }),
  pause: z.strictObject({}),
  stop: z.strictObject({}),
  resume: z.strictObject({ to: z.exactOptional(activeStatusSchema) }),
  limits: z.strictObject({ limits: limitsSchema }),
  monthLimit: z.strictObject({ microUsd: microUsd.positive() }),
  addRepo: newRepoSchema,
  /** Names the version that the person changed, so that nobody's newer change is undone. */
  repoSettings: z.strictObject({ version: positive, settings: repoSettingsSchema }),
};
export type Commands = { [K in keyof typeof commandSchemas]: z.infer<(typeof commandSchemas)[K]> };
/** The commands that act on one run. */
export type RunCommandName = Exclude<
  keyof Commands,
  "create" | "monthLimit" | "addRepo" | "repoSettings"
>;
