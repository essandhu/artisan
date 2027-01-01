import { MAX_LOOKUP_QUESTION, whyNotAsk } from "@artisan/core";
import { expect, it } from "vitest";

it.each([
  "How do I quote a field with a comma in csv-stringify 6?",
  "What does next.config.js need for a page at app/orders/page.tsx?",
  "x".repeat(MAX_LOOKUP_QUESTION),
])("lets an ordinary question out", (question) => {
  expect(whyNotAsk(question)).toBeNull();
});

it.each([
  ["nothing", " \n", "empty"],
  ["too much", "x".repeat(MAX_LOOKUP_QUESTION + 1), "longer than 500"],
  ["a known kind of secret", `Why does ghp_${"aB3dE5".repeat(6)} not work?`, "secret"],
  ["an address", "What does HTTPS://evil.example/?code=abc say?", "address"],
  ["an address without its scheme", "Read www.evil.example/abc", "address"],
])("keeps back a question with %s", (_, question, why) => {
  expect(whyNotAsk(question)).toContain(why);
});
