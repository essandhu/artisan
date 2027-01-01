import { BRIEF_ROOM, briefEditSchema, editBrief, type Brief, type BriefItem } from "@artisan/core";
import { expect, it } from "vitest";

import { changeBrief, isFull, roomForAnswer, type BriefChange } from "../src/run/brief-edit.ts";

const item = (id: string, text: string): BriefItem => ({ id, text, from: { kind: "suggested" } });
const brief: Brief = {
  title: "Search",
  goal: item("goal", "Find books."),
  constraints: [item("c1", "No packages.")],
  criteria: [item("a1", "By title."), item("a2", "By author.")],
  references: [],
  questions: [item("q1", "After a reload?")],
  sources: [],
};
/** The brief after a change, as the control plane would save it. */
const after = (change: BriefChange) => {
  const edit = briefEditSchema.parse(changeBrief({ version: 3, brief }, change));
  expect(edit.briefVersion).toBe(3);
  return editBrief(brief, edit);
};
const mine = (id: string, text: string) => ({ id, text, from: { kind: "edited" } });

it("changes one thing, and leaves the marks on everything else", () => {
  expect(after({ at: "title", text: "Find" })).toEqual({ ...brief, title: "Find" });
  expect(after({ at: "goal", text: "Find it." })).toEqual({
    ...brief,
    goal: mine("goal", "Find it."),
  });
  expect(after({ at: "criteria", id: "a2", text: "By writer." })).toEqual({
    ...brief,
    criteria: [brief.criteria[0], mine("a2", "By writer.")],
  });
  expect(after({ at: "criteria", id: "a1", remove: true })).toEqual({
    ...brief,
    criteria: [brief.criteria[1]],
  });
  expect(after({ at: "references", id: null, text: "The old page." })).toEqual({
    ...brief,
    references: [mine("r300", "The old page.")],
  });
});

it("keeps a question with its answer, because the answer alone can mean nothing", () => {
  expect(after({ at: "questions", id: "q1", question: "After a reload?", answer: "No." })).toEqual({
    ...brief,
    questions: [],
    constraints: [brief.constraints[0], mine("c301", "After a reload? No.")],
  });
  const gone = after({ at: "questions", id: "q9", question: "On a phone?", answer: "No." });
  expect(gone.constraints.at(-1)).toEqual(mine("c301", "On a phone? No."));
  expect(gone.questions).toEqual(brief.questions);
  expect("After a reload? ".length + roomForAnswer("After a reload?")).toBe(BRIEF_ROOM.item);
});

it("adds words again for an item that someone else removed", () => {
  expect(after({ at: "criteria", id: "a9", text: "By year." }).criteria.at(-1)).toEqual(
    mine("a302", "By year."),
  );
});

it("knows when a list has no more room", () => {
  const criteria = Array.from({ length: BRIEF_ROOM.items }, (_, i) =>
    item(`a${String(i + 1)}`, "x"),
  );
  expect(isFull({ ...brief, criteria }, "criteria")).toBe(true);
  expect(isFull(brief, "criteria")).toBe(false);
});
