import { MAX_LOOKUP_QUESTION, whyNotAsk } from "@artisan/core";
import { expect, it } from "vitest";

it.each([
  "How do I quote a field with a comma in csv-stringify 6?",
  "What does next.config.js need for a page at app/orders/page.tsx?",
  "How do Node.js/TypeScript projects set paths, and/or does next.config.js?",
  "Does Array.prototype.map in lib/orders.ts skip holes, e.g. in v1.2/v1.3?",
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
  ["a site with a path", "Read docs.example.com/a/b?x=1", "address"],
  ["a site with a path in brackets", "Read this (evil.example:8080/abc)", "address"],
  ["a site with a query", "Open evil.example?code=abc", "address"],
  ["a site with a path and query", "Open evil.example/?code=abc", "address"],
  ["an address that leaves out only its scheme", "Read //evil.example", "address"],
  ["a dot after the site", "Open evil.example./?code=abc", "address"],
  ["an encoded site", "Read a.xn--p1ai/abc", "address"],
  ["a site in other letters", "Read пример.рф/abc", "address"],
  ["an address with one slash", "Read http:/evil.example", "address"],
  ["the number of a machine", "Read 192.0.2.1/abc", "address"],
])("keeps back a question with %s", (_, question, why) => {
  expect(whyNotAsk(question)).toContain(why);
});
