import { BRIEF_ROOM, type Brief, type BriefEdit } from "@artisan/core";

import type { BriefVersion } from "./source.ts";

/** The lists of a brief, in the order that they are shown in. */
export const LISTS = [
  { name: "criteria", title: "Done when", add: "Add a check" },
  { name: "constraints", title: "Constraints", add: "Add a constraint" },
  { name: "questions", title: "Open questions", add: "Add a question" },
  { name: "references", title: "References", add: "Add a reference" },
] as const;
export type ListName = (typeof LISTS)[number]["name"];

/** One thing that a person changes in a brief. Without an id, it adds an item. */
export type BriefChange =
  | { at: "title"; text: string }
  | { at: "goal"; text: string }
  | { at: ListName; id: string | null; text: string }
  | { at: ListName; id: string; remove: true }
  /** The answer takes the question's place, and joins what the agent must keep to. */
  | { at: "questions"; id: string; answer: string };

export const isFull = (brief: Brief, list: ListName): boolean =>
  brief[list].length >= BRIEF_ROOM.items;

const withQuestion = (question: string, answer: string) => `${question} ${answer}`;
/** How long an answer can be, because its question is kept with it. */
export const roomForAnswer = (question: string): number =>
  Math.max(0, BRIEF_ROOM.item - withQuestion(question, "").length);

/** The whole brief with one change, as the API takes it. */
export function changeBrief({ version, brief }: BriefVersion, change: BriefChange): BriefEdit {
  const plain = (name: ListName) => brief[name].map(({ id, text }) => ({ id, text }));
  const edit: BriefEdit = {
    briefVersion: version,
    title: brief.title,
    goal: brief.goal.text,
    constraints: plain("constraints"),
    criteria: plain("criteria"),
    references: plain("references"),
    questions: plain("questions"),
  };
  if (change.at === "title" || change.at === "goal") {
    return { ...edit, [change.at]: change.text };
  }
  const items = edit[change.at];
  if ("answer" in change) {
    const question = items.find(({ id }) => id === change.id);
    const text = question ? withQuestion(question.text, change.answer) : change.answer;
    return {
      ...edit,
      questions: items.filter((item) => item !== question),
      constraints: [...edit.constraints, { text }],
    };
  }
  if ("remove" in change)
    return { ...edit, [change.at]: items.filter(({ id }) => id !== change.id) };
  const { id, text } = change;
  // One that was removed in the meantime is added again, so that no words are lost.
  const isThere = items.some((item) => item.id === id);
  return {
    ...edit,
    [change.at]: isThere
      ? items.map((item) => (item.id === id ? { id: item.id, text } : item))
      : [...items, { text }],
  };
}
