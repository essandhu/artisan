import type { Brief } from "@artisan/core";

/** A brief that a person wrote, with nothing in it but a goal. */
export const briefOf = (goal: string): Brief => ({
  title: goal.split("\n")[0] ?? "",
  goal: { id: "goal", text: goal, from: { kind: "edited" } },
  ...{ constraints: [], criteria: [], references: [], questions: [], sources: [] },
});
