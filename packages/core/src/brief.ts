import { z } from "zod";

import type { BriefMaterial } from "./input.ts";
import { removeSecretsFromJson } from "./secrets.ts";
import { positive, text, type TokenCounts } from "./values.ts";

const MAX_TITLE = 200;
const MAX_ITEM = 2000;
const MAX_QUOTE = 1000;
const MAX_ITEMS = 30;
/** How much a person can write in a brief. */
export const BRIEF_ROOM = { title: MAX_TITLE, item: MAX_ITEM, items: MAX_ITEMS };
/** Fewer characters than this would be found in almost any text, and so would show nothing. */
const LEAST_QUOTE = 8;

/** The lists of a brief, each with the letter that the ids of its items begin with. */
const LISTS = { constraints: "c", criteria: "a", references: "r", questions: "q" } as const;
type ListName = keyof typeof LISTS;
const LIST_NAMES = Object.keys(LISTS) as ListName[];

const sourceId = z.string().regex(/^s[1-9]\d{0,3}$/);

/** Something that the brief was drafted from. */
const briefSourceSchema = z.strictObject({
  id: sourceId,
  kind: z.enum(["text", "image", "file", "github-issue"]),
  label: text(300),
  url: z.exactOptional(text(2000)),
  trust: z.enum(["user", "outside"]),
});
export type BriefSource = z.infer<typeof briefSourceSchema>;

/** Where an item comes from. The harness decides this, and neither a model nor a client does. */
const originSchema = z.discriminatedUnion("kind", [
  /** These words stand in that source. That says nothing about whether the item follows from them. */
  z.strictObject({ kind: z.literal("quoted"), source: sourceId, quote: text(MAX_QUOTE) }),
  /** The model says that it is from this image or PDF, which the harness cannot read. */
  z.strictObject({
    ...{ kind: z.literal("unchecked"), source: sourceId },
    quote: z.exactOptional(text(MAX_QUOTE)),
  }),
  /** The model wrote it, and named no words that could be found. */
  z.strictObject({ kind: z.literal("suggested") }),
  /** A person wrote or changed it in the brief. */
  z.strictObject({ kind: z.literal("edited") }),
]);
export type BriefOrigin = z.infer<typeof originSchema>;

const itemSchema = z.strictObject({
  /** Stays the same from one version of the brief to the next, and is never given out again. */
  id: z.string().regex(/^(goal|[a-z][1-9]\d{0,8})$/),
  text: text(MAX_ITEM),
  from: originSchema,
});
export type BriefItem = z.infer<typeof itemSchema>;
const items = z.array(itemSchema).max(MAX_ITEMS);
const title = text(MAX_TITLE).refine((value) => !/[\r\n]/.test(value), "must be one line");

/** What a run is to do. A person approves one version of it, and that never changes. */
export const briefSchema = z.strictObject({
  title,
  goal: itemSchema,
  constraints: items,
  /** How to tell that the work is done. */
  criteria: items,
  /** Things to look at, such as a page or a design that a source names. */
  references: items,
  /** What the sources leave open. */
  questions: items,
  sources: z.array(briefSourceSchema).max(200),
});
export type Brief = z.infer<typeof briefSchema>;

const written = text(MAX_ITEM).refine((value) => value.trim() !== "", "must not be blank");
const editedItems = z
  .array(z.strictObject({ id: z.exactOptional(text(20)), text: written }))
  .max(MAX_ITEMS);
/** A brief as a person changed it. An item without an id is new. */
export const briefEditSchema = z.strictObject({
  /** The version that it replaces, so that two people cannot undo each other's changes. */
  briefVersion: positive,
  title: title.refine((value) => value.trim() !== "", "must not be blank"),
  goal: written,
  constraints: editedItems,
  criteria: editedItems,
  references: editedItems,
  questions: editedItems,
});
export type BriefEdit = z.infer<typeof briefEditSchema>;

const draftItem = z.object({ text: z.string(), source: z.string(), quote: z.string() });
/** What a model is asked for. It is untrusted, also where it says what something is based on. */
export const briefDraftSchema = z.object({
  title: z.string(),
  goal: draftItem,
  constraints: z.array(draftItem),
  criteria: z.array(draftItem),
  references: z.array(draftItem),
  questions: z.array(draftItem),
});
export type BriefDraft = z.infer<typeof briefDraftSchema>;

/** Material with the id that a brief names it by. */
export type NumberedMaterial = BriefMaterial & { id: string };

export const numbered = (material: BriefMaterial[]): NumberedMaterial[] =>
  material.map((one, i) => ({ ...one, id: `s${String(i + 1)}` }));

/** Only what Postgres can store, and never half a character at the end. */
const cut = (value: string, maxLength: number) =>
  value
    .replaceAll("\0", "")
    .toWellFormed()
    .trim()
    .slice(0, maxLength)
    .replace(/[\ud800-\udbff]$/, "");
/** Line breaks and indents get lost easily when words are repeated. */
const simple = (value: string) => value.replace(/\s+/g, " ").trim();

function originOf(
  { source: id, quote }: z.infer<typeof draftItem>,
  sources: NumberedMaterial[],
): BriefOrigin {
  const source = sources.find((one) => one.id === id);
  if (!source) return { kind: "suggested" };
  if (source.content.type !== "text") {
    const words = cut(simple(quote), MAX_QUOTE);
    return { kind: "unchecked", source: id, ...(words !== "" && { quote: words }) };
  }
  const [all, words] = [simple(source.content.text), simple(quote)];
  const isTelling = words.length >= LEAST_QUOTE || (words !== "" && words === all);
  if (!isTelling || !all.includes(words)) return { kind: "suggested" };
  return { kind: "quoted", source: id, quote: cut(words, MAX_QUOTE) };
}

/**
 * Makes a brief of what a model drafted, without known kinds of secret. Each item is marked with the
 * source that it quotes, if the quote is really there or cannot be checked. Returns null if there is no goal in it.
 */
export function toBrief(given: BriefDraft, sources: NumberedMaterial[]): Brief | null {
  const draft = briefDraftSchema.parse(removeSecretsFromJson(given));
  const toItem = (id: string, item: z.infer<typeof draftItem>): BriefItem => ({
    ...{ id, text: cut(item.text, MAX_ITEM), from: originOf(item, sources) },
  });
  const listOf = (name: ListName) =>
    draft[name]
      .filter((item) => cut(item.text, MAX_ITEM) !== "")
      .slice(0, MAX_ITEMS)
      .map((item, i) => toItem(`${LISTS[name]}${String(i + 1)}`, item));
  const goal = toItem("goal", draft.goal);
  if (goal.text === "") return null;
  return briefSchema.parse({
    title: cut(simple(draft.title), MAX_TITLE) || cut(simple(goal.text), MAX_TITLE),
    goal,
    ...Object.fromEntries(LIST_NAMES.map((name) => [name, listOf(name)])),
    sources: sources.map(({ id, source, trust }) => ({
      ...{ id, kind: source.kind, label: source.label, trust },
      ...(source.url !== undefined && { url: source.url }),
    })),
  });
}

/**
 * The next version of a brief, without known kinds of secret. What a person did not change keeps the
 * mark of where it is from.
 */
export function editBrief(brief: Brief, given: BriefEdit): Brief {
  const edit = briefEditSchema.parse(removeSecretsFromJson(given));
  const from: BriefOrigin = { kind: "edited" };
  // Each version has ids of its own to give, so an open change cannot hit an item that replaced its
  // own. A list never has as many as 100 items.
  const firstId = edit.briefVersion * 100;
  const listOf = (name: ListName): BriefItem[] => {
    const before = new Map(brief[name].map((item) => [item.id, item]));
    const taken = new Set<string>();
    return edit[name].map(({ id, text }, i) => {
      const old = id !== undefined && !taken.has(id) ? before.get(id) : undefined;
      if (!old) return { id: `${LISTS[name]}${String(firstId + i)}`, text, from };
      taken.add(old.id);
      return old.text === text ? old : { id: old.id, text, from };
    });
  };
  const { goal } = brief;
  return briefSchema.parse({
    title: edit.title,
    goal: goal.text === edit.goal ? goal : { id: goal.id, text: edit.goal, from },
    ...Object.fromEntries(LIST_NAMES.map((name) => [name, listOf(name)])),
    sources: brief.sources,
  });
}

/** How a request for a draft ended, and what it cost. */
export type Drafting = {
  /** Without tokens, the cost is not known and this is the most it can be, unless it is 0. */
  cost: { microUsd: number; tokens?: TokenCounts };
} & (
  | { outcome: "drafted"; draft: BriefDraft }
  /** `isPassing` says that it was free, and that trying again soon may work. */
  | { outcome: "failed"; reason: string; isPassing: boolean }
);

/** A request for a draft that is ready to be sent, or why there is none. */
export type PreparedDraft =
  | {
      isReady: true;
      /** The most that it can cost. */
      maxMicroUsd: number;
      /** Call it once. Never fails, because what it cost has to be known. Ends by itself. */
      send(): Promise<Drafting>;
    }
  | {
      isReady: false;
      /** `unreadable` means that something is wrong with an image or a PDF. */
      why: "too_large" | "unreadable" | "unusable" | "unavailable";
      reason: string;
    };

/** Drafts briefs. It gets the material and nothing else of the run, and has no tools. */
export interface BriefWriter {
  readonly model: string;
  /** The most that any draft of it can cost. */
  readonly maxMicroUsd: number;
  /** Spends nothing. Ends by itself. */
  prepare(sources: NumberedMaterial[]): Promise<PreparedDraft>;
}
