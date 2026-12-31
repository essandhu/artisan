import { z } from "zod";

import { activeStatusSchema } from "./events.ts";
import { runInputSchema } from "./input.ts";
import { id, limitsSchema, microUsd, positive, text } from "./values.ts";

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
  messages: z.strictObject({ text: text(20_000) }),
  pause: z.strictObject({}),
  stop: z.strictObject({}),
  resume: z.strictObject({ to: z.exactOptional(activeStatusSchema) }),
  limits: z.strictObject({ limits: limitsSchema }),
  monthLimit: z.strictObject({ microUsd: microUsd.positive() }),
};
export type Commands = { [K in keyof typeof commandSchemas]: z.infer<(typeof commandSchemas)[K]> };
