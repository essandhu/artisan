import { z } from "zod";

import type { ChargedTo } from "./model-use.ts";
import { hasSecret } from "./secrets.ts";
import { microUsd, text, type TokenCounts } from "./values.ts";

/** Long enough for a question, and too short to carry much of a repo. */
export const MAX_LOOKUP_QUESTION = 500;
export const MAX_LOOKUP_ANSWER = 4000;
const MAX_REASON = 500;
const MAX_TITLE = 300;
export const MAX_LOOKUP_PAGES = 20;
/** A reader has a minute. After longer than this, its answer is lost. */
export const MAX_LOOKUP_MS = 90_000;

/** What a lookup costs, in millionths of a dollar. People are told all three. See decision 27. */
export const LOOKUP_COST = {
  /** What is expected, mostly for searches. */
  usual: 30_000,
  /**
   * What is held back for one, and counted if its real cost is not known. The API does not say how
   * long the results of a search are, or how often it reads all of them again. So this is a generous
   * guess and not a maximum: 3 searches, and 220,000 tokens at the higher price for long prompts.
   */
  held: 150_000,
  /** In theory: everything read again 10 times, with a million tokens each time. */
  worst: 5_500_000,
} as const;

/** A page that the reader read. Its title is whatever the page says. */
export const lookupPageSchema = z.strictObject({
  url: text(2000).pipe(z.url({ protocol: /^https?$/ })),
  title: z.exactOptional(text(MAX_TITLE)),
});
export type LookupPage = z.infer<typeof lookupPageSchema>;

const pages = z.array(lookupPageSchema).max(MAX_LOOKUP_PAGES);
const reason = text(MAX_REASON);
/** What it cost. An estimate is what was held back for it, because the real cost is not known. */
const cost = { microUsd, isEstimate: z.exactOptional(z.literal(true)) };
/** How a question ended. The answer was written from web pages, so it is untrusted. */
export const lookupResultSchema = z.discriminatedUnion("outcome", [
  z.strictObject({
    outcome: z.literal("answered"),
    answer: text(MAX_LOOKUP_ANSWER),
    pages: pages.min(1),
    ...cost,
  }),
  z.strictObject({ outcome: z.literal("not_found"), pages, ...cost }),
  /** It never reached the reader. */
  z.strictObject({ outcome: z.literal("refused"), reason }),
  z.strictObject({ outcome: z.literal("failed"), reason, pages, ...cost }),
]);
export type LookupResult = z.infer<typeof lookupResultSchema>;

/** Answers questions of agents about the world outside their repo. */
export interface Lookups {
  /** The same key again gives the same result, and costs nothing more. */
  ask(question: {
    idempotencyKey: string;
    question: string;
    chargedTo: ChargedTo;
  }): Promise<LookupResult>;
}

/** Where a reader may look, as a repo's settings say. */
export interface LookupScope {
  /** Names of documentation sites. Each includes the sites below it. */
  sites: string[];
  isWholeWeb: boolean;
}

export type Reading = {
  /** Without tokens, the cost is not known, unless it is 0. */
  cost: { microUsd: number; tokens?: TokenCounts };
  pages: LookupPage[];
} & (
  | { outcome: "answered"; answer: string }
  | { outcome: "not_found" }
  | { outcome: "failed"; reason: string }
);

/** Looks something up. It is given the question and the scope, and can reach nothing of the run. */
export interface WebReader {
  readonly model: string;
  /** What to hold back from the attempt's limit while it reads. */
  readonly maxMicroUsd: number;
  /** Never fails, because what it cost has to be known. Has to end within a minute. */
  read(question: string, scope: LookupScope): Promise<Reading>;
}

/**
 * An address, with or without the `https:` before it. Without, only a path or a query tells it from
 * a name such as `next.config.js`, and the last part must not be a kind of file, as in
 * `Node.js/TypeScript`.
 */
const NAME = String.raw`[\p{L}\p{N}_-]`;
const ADDRESS = new RegExp(
  [
    String.raw`[a-z][a-z0-9+.-]*:\/\/|https?:[\\/]|\bwww\.|\/\/${NAME}+\.${NAME}`,
    String.raw`(?<![\p{L}\p{N}_./-])(?:(?:${NAME}+\.)+(?!(?:[cm]?[jt]s|[jt]sx|json|css|html)\b)(?:xn--${NAME}+|\p{L}{2,})|\d+(?:\.\d+){3})\.?(?::\d+)?(?:\/|\?${NAME})`,
  ].join("|"),
  "iu",
);

/** Says why a question may not leave the harness, or returns null if it may. */
export function whyNotAsk(question: string): string | null {
  if (question.trim() === "") return "The question is empty.";
  if (question.length > MAX_LOOKUP_QUESTION) {
    return `The question is longer than ${String(MAX_LOOKUP_QUESTION)} characters. Ask for one thing, in your own words.`;
  }
  if (hasSecret(question)) return "The question seems to hold a secret, such as a key.";
  if (ADDRESS.test(question)) {
    return "The question holds a web address, or something like one. Ask what you want to know, and the reader finds the page. Write names such as `Promise.all` apart, without a slash between them.";
  }
  return null;
}
