import fails from "../recordings/fails.json" with { type: "json" };
import overBudget from "../recordings/over-budget.json" with { type: "json" };
import succeeds from "../recordings/succeeds.json" with { type: "json" };
import { recordingSchema } from "./recording.ts";

/** Written by hand. The people, repos, ids and costs in them are made up. */
export const recordings = {
  /** Drafts a brief, builds it while being steered, passes its checks and opens a pull request. */
  succeeds: recordingSchema.parse(succeeds),
  /** Fails its checks, goes back to the agent, and pauses when the agent crashes. */
  fails: recordingSchema.parse(fails),
  /** Spends its whole limit while building, and pauses. */
  overBudget: recordingSchema.parse(overBudget),
};
