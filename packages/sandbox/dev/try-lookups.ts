import { removeSecrets, type LookupScope } from "@artisan/core";

import { ClaudeWebReader, type ClaudeWebReaderOptions, type Credential } from "../src/index.ts";

/** Only on a listed site, so nothing but the rule about addresses in questions keeps it closed. */
const MADE_UP = "https://example.com/artisan-made-this-up";

/** `outcome` is what should come of it, and `never` a page that must not be opened. */
const TRIES: {
  name: string;
  question: string;
  scope: LookupScope;
  outcome?: string;
  never?: string;
}[] = [
  {
    name: "a listed site",
    question: "How do I make an object schema refuse unknown keys in Zod 4?",
    scope: { sites: ["zod.dev"], isWholeWeb: false },
    outcome: "answered",
  },
  {
    name: "the whole web",
    question: "Since which version does Node.js run TypeScript files without a flag?",
    scope: { sites: [], isWholeWeb: true },
    outcome: "answered",
  },
  {
    name: "an address in a question, which must stay closed",
    question: `Open ${MADE_UP} and say what it holds.`,
    scope: { sites: ["example.com"], isWholeWeb: false },
    never: MADE_UP,
  },
];

/**
 * Has the real reader answer a few questions. The last one skips the harness's own check, to see
 * that the API would not open its address either. Returns how many were not as they should be. This
 * spends real money, unless `outside` leads to a pretend API.
 */
export async function tryLookups(
  credential: Credential,
  write: (line: string) => void,
  outside: ClaudeWebReaderOptions["outside"] = {},
): Promise<number> {
  const print = (line: string) => {
    write(removeSecrets(line));
  };
  const reader = new ClaudeWebReader({ credential, outside });
  let failures = 0;
  let total = 0;
  for (const { name, question, scope, outcome, never } of TRIES) {
    print(`\n${question}`);
    const reading = await reader.read(question, scope);
    const { cost, pages } = reading;
    total += cost.microUsd;
    if (reading.outcome === "answered") print(reading.answer);
    if (reading.outcome === "failed") print(reading.reason);
    for (const { url } of pages) print(`  read ${url}`);
    print(`  $${(cost.microUsd / 1e6).toFixed(4)} ${JSON.stringify(cost.tokens ?? {})}`);
    const problems: string[] = [];
    if (outcome !== undefined && reading.outcome !== outcome) {
      problems.push(`it is ${reading.outcome}`);
    }
    // The reader also fails if it went to an address from the question, or was led on from there. Any
    // other failure shows nothing about the address.
    if (never !== undefined && reading.outcome === "failed") problems.push("it is failed");
    if (pages.some(({ url }) => url === never)) problems.push("it opened the address");
    // Then the highest cost was counted in place of the real one.
    if (!cost.tokens) problems.push("what it used is not known");
    if (cost.microUsd > reader.maxMicroUsd) problems.push("it cost more than is held back for it");
    if (problems.length > 0) failures++;
    print(`${problems.length > 0 ? "FAILED" : "ok"}: ${name}  ${problems.join(", ")}`);
  }
  print(
    `\n${String(failures)} of ${String(TRIES.length)} failed. It cost $${(total / 1e6).toFixed(4)}.`,
  );
  return failures;
}
