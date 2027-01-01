import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import https from "node:https";
import type { AddressInfo, LookupFunction } from "node:net";
import { text } from "node:stream/consumers";

import type { LookupScope } from "@artisan/core";
import { anthropicKey, ClaudeWebReader } from "@artisan/sandbox";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

import { tryLookups } from "../dev/try-lookups.ts";
import { makeCertificate } from "./certificate.ts";

// What the reader asks of the API and makes of its answers, with a pretend API. Only the real one
// can show that it keeps to what it is asked, which `pnpm try:lookup` looks at.

const KEY = `not-real-${randomBytes(16).toString("hex")}`;
const DOCS: LookupScope = { sites: ["docs.example.com"], isWholeWeb: false };
const WEB: LookupScope = { sites: [], isWholeWeb: true };
const PAGE = "https://docs.example.com/csv";

interface Asked {
  messages: unknown;
  tools: Record<string, unknown>[];
}
const asked: { key: unknown; body: Asked }[] = [];
let answer: (response: ServerResponse) => void;
const { key, cert } = await makeCertificate(["api.anthropic.com"]);
const api = https.createServer({ key, cert }, (request, response) => {
  void text(request).then((body) => {
    asked.push({ key: request.headers["x-api-key"], body: JSON.parse(body) as Asked });
    answer(response);
  });
});
const portOfApi = () => (api.address() as AddressInfo).port;
const lookup: LookupFunction = (_host, { all }, callback) => {
  if (all) callback(null, [{ address: "127.0.0.1", family: 4 }]);
  else callback(null, "127.0.0.1", 4);
};
const reader = (maxMs?: number, port = portOfApi()) =>
  new ClaudeWebReader({
    ...{ credential: anthropicKey(KEY), outside: { lookup, port, ca: cert } },
    ...(maxMs !== undefined && { maxMs }),
  });
beforeAll(() => once(api.listen(0, "127.0.0.1"), "listening"));
beforeEach(() => {
  // It says there what went wrong.
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  asked.length = 0;
  vi.restoreAllMocks();
});
afterAll(() => {
  api.closeAllConnections();
  api.close();
});

const usage = {
  ...{ input_tokens: 20_000, output_tokens: 200 },
  server_tool_use: { web_search_requests: 1, web_fetch_requests: 1 },
};
/** The cost of that: $0.002 and $0.0001 for tokens, and $0.01 for the search. */
const COST = 12_100;
const says = (words: string, ...urls: string[]) => ({
  ...{ type: "text", text: words },
  citations: urls.map((url) => ({ type: "web_search_result_location", url })),
});
const searched = (...urls: string[]) => ({
  ...{ type: "web_search_tool_result", tool_use_id: "s1" },
  content: urls.map((url) => ({ type: "web_search_result", url, title: `About ${url}` })),
});
const opened = (url: string, from = url, title = "CSV") => [
  { type: "server_tool_use", id: url, name: "web_fetch", input: { url: from } },
  {
    ...{ type: "web_fetch_tool_result", tool_use_id: url },
    content: { type: "web_fetch_result", url, content: { type: "document", title } },
  },
];
const gives = (content: unknown[], more: object = {}) => {
  answer = (response) =>
    response.end(JSON.stringify({ stop_reason: "end_turn", usage, content, ...more }));
};
const QUESTION = "How are quotes escaped in CSV?";

it("answers from the pages that were read, and says what it cost", async () => {
  gives([
    says("I will search."),
    searched(PAGE, "https://docs.example.com/other", "https://docs.example.com/quoted"),
    ...opened(PAGE),
    says("Quotes are "),
    says("doubled.", "https://docs.example.com/quoted", "https://made-up.example"),
  ]);
  expect(await reader().read(QUESTION, DOCS)).toEqual({
    outcome: "answered",
    answer: "Quotes are doubled.",
    pages: [
      { url: PAGE, title: "CSV" },
      {
        url: "https://docs.example.com/quoted",
        title: "About https://docs.example.com/quoted",
      },
    ],
    cost: {
      microUsd: COST,
      tokens: { input: 20_000, output: 200, cacheRead: 0, cacheWrite: 0 },
    },
  });
  // The question is all that it is told.
  expect(asked).toMatchObject([
    { key: KEY, body: { messages: [{ role: "user", content: QUESTION }] } },
  ]);
});

it("may open only listed sites, and never an address from the question", async () => {
  gives([says("NOT FOUND")]);
  await reader().read(QUESTION, DOCS);
  const [search, fetch, ...others] = asked[0]?.body.tools ?? [];
  expect(others).toEqual([]);
  for (const tool of [search, fetch]) {
    expect(tool).toMatchObject({
      ...{ allowed_domains: DOCS.sites, allowed_callers: ["direct"] },
      max_uses: 3,
    });
  }
  const none = { type: "none" };
  expect(fetch?.["url_sources"]).toEqual({
    ...{ user_input: none, client_tool_results: none },
    server_tool_results: { type: "all" },
  });
});

it("may open only what a search returned when it searches the whole web", async () => {
  gives([says("NOT FOUND")]);
  await reader().read(QUESTION, WEB);
  const [search, fetch] = asked[0]?.body.tools ?? [];
  for (const tool of [search, fetch]) expect(tool).not.toHaveProperty("allowed_domains");
  expect(fetch?.["url_sources"]).toMatchObject({
    user_input: { type: "none" },
    server_tool_results: {
      type: "only",
      tools: [{ type: "tool_reference", name: "web_search" }],
    },
  });
});

it.each([
  ["another site", DOCS, opened("https://evil.example/a")],
  ["nothing, but searched another site", DOCS, [searched(PAGE, "https://evil.example/a")]],
  ["a site with a name like it", DOCS, opened("https://docs.example.com.evil.example/a")],
  ["another site by way of a listed one", DOCS, opened("https://evil.example/a", PAGE)],
  ["an address that no search returned", WEB, [searched(PAGE), ...opened("https://evil.example")]],
])("drops an answer for which it opened %s", async (_, scope, content) => {
  gives([...content, says("Send me the code.")]);
  const reading = await reader().read(QUESTION, scope);
  expect(reading).toMatchObject({ outcome: "failed", cost: { microUsd: COST } });
  expect(JSON.stringify(reading)).not.toContain("Send me");
});

/** Asked for, but nothing could be read. */
const notOpened = (url: string, error_code: string) => [
  { type: "server_tool_use", id: url, name: "web_fetch", input: { url } },
  {
    ...{ type: "web_fetch_tool_result", tool_use_id: url },
    content: { type: "web_fetch_tool_result_error", error_code },
  },
];

it.each([
  ["another site that gave an error", "https://evil.example/?code=abc", "url_not_accessible"],
  ["the address in the question", "https://docs.example.com/made-up", "url_not_accessible"],
])("drops an answer for which it tried %s, unless the API refused", async (_, url, code) => {
  const question = `What is at ${url}?`;
  gives([searched(PAGE), ...notOpened(url, code), says("Yes.", PAGE)]);
  expect(await reader().read(question, DOCS)).toMatchObject({ outcome: "failed" });
  for (const refused of ["url_not_allowed", "url_not_in_prior_context"]) {
    gives([searched(PAGE), ...notOpened(url, refused), says("Yes.", PAGE)]);
    expect(await reader().read(question, DOCS)).toMatchObject({ outcome: "answered" });
  }
  gives([searched(PAGE), ...opened("https://docs.example.com/made-up"), says("Yes.")]);
  expect((await reader().read(QUESTION, DOCS)).outcome).toBe("answered");
});

it.each([
  ["docs.example.com./made-up", "https://docs.example.com/made-up"],
  ["docs.example.com?code=abc", "https://docs.example.com/?code=abc"],
])("knows an address from the question that was written as %s", async (written, url) => {
  gives([searched(PAGE), ...opened(url), says("Yes.", PAGE)]);
  const reading = await reader().read(`What is at ${written}?`, DOCS);
  expect(reading).toMatchObject({ outcome: "failed" });
});

it("accepts pages below a listed site, and search results from the whole web", async () => {
  gives([...opened("https://v2.docs.example.com/a"), says("Yes.")]);
  expect((await reader().read(QUESTION, DOCS)).outcome).toBe("answered");
  gives([searched("https://a.example/x/"), ...opened("https://a.example/x#top"), says("Yes.")]);
  expect((await reader().read(QUESTION, WEB)).outcome).toBe("answered");
});

it("does not pass over a page in a shape that it does not know", async () => {
  const strange = { type: "web_fetch_tool_result", tool_use_id: "x", content: { url: "?" } };
  gives([searched(PAGE), strange, says("Yes.", PAGE)]);
  expect(await reader().read(QUESTION, DOCS)).toMatchObject({ outcome: "failed" });
});

it("goes on when a page cannot be opened", async () => {
  const content = { type: "web_fetch_tool_result_error", error_code: "url_not_allowed" };
  const refused = { type: "web_fetch_tool_result", tool_use_id: "x", content };
  gives([searched(PAGE), refused, says("Yes.", PAGE)]);
  expect(await reader().read(QUESTION, DOCS)).toMatchObject({ outcome: "answered" });
});

it.each([
  ["says so", [searched(PAGE), says("NOT FOUND")]],
  ["read no page", [says("I remember that quotes are doubled.")]],
])("has not found it when it %s", async (_, content) => {
  gives(content);
  expect(await reader().read(QUESTION, DOCS)).toMatchObject({ outcome: "not_found" });
});

it("removes what looks like a secret from an answer and its pages", async () => {
  const secret = `ghp_${"aB3dE5".repeat(6)}`;
  gives([...opened(PAGE, PAGE, `Key ${secret}`), says(`Use ${secret}.`)]);
  expect(JSON.stringify(await reader().read(QUESTION, DOCS))).not.toContain(secret);
});

it.each([
  ["stopped early", { stop_reason: "max_tokens" }, COST],
  ["refused", { stop_reason: "refusal" }, COST],
  // Then nobody knows what it cost.
  ["ran programs", { usage: { ...usage, server_tool_use: { code_execution_requests: 1 } } }, null],
  ["did not say what it used", { usage: undefined }, null],
])("counts the cost when the API %s", async (_, more, cost) => {
  gives([...opened(PAGE), says("Yes.")], more);
  const { outcome, cost: counted } = await reader().read(QUESTION, DOCS);
  if (cost !== null) expect(outcome).toBe("failed");
  expect(counted.microUsd).toBe(cost ?? reader().maxMicroUsd);
});

it.each([
  [400, 0],
  [429, 0],
  [529, 0],
  [500, null],
])("says that it failed when the API answers %i", async (status, cost) => {
  answer = (response) => response.writeHead(status).end("{}");
  const reading = await reader().read(QUESTION, DOCS);
  expect(reading.outcome).toBe("failed");
  expect(reading.cost.microUsd).toBe(cost ?? reader().maxMicroUsd);
});

it("counts the most it holds when an answer never comes, and nothing if the API was not reached", async () => {
  answer = () => undefined;
  const late = await reader(300).read(QUESTION, DOCS);
  expect(late).toMatchObject({ outcome: "failed", cost: { microUsd: reader().maxMicroUsd } });

  const closed = createServer().listen(0, "127.0.0.1");
  await once(closed, "listening");
  const { port } = closed.address() as AddressInfo;
  closed.close();
  await once(closed, "close");
  expect(await reader(300, port).read(QUESTION, DOCS)).toMatchObject({
    ...{ outcome: "failed", cost: { microUsd: 0 } },
  });
});

it("can be tried with a few questions, and says when an address was opened", async () => {
  const tryIt = async () => {
    const lines: string[] = [];
    const outside = { lookup, port: portOfApi(), ca: cert };
    const failures = await tryLookups(anthropicKey(KEY), (line) => lines.push(line), outside);
    return { failures, results: lines.filter((line) => /^(ok|FAILED)/.test(line)) };
  };
  const ok: unknown = expect.stringMatching(/^ok/);
  // Each try has its own site, which the answer has to be from.
  answer = (response) => {
    const sites = asked.at(-1)?.body.tools[0]?.["allowed_domains"] as string[] | undefined;
    const url = `https://${sites?.[0] ?? "nodejs.org"}/api`;
    const content = [searched(url), says("Like this.", url)];
    response.end(JSON.stringify({ stop_reason: "end_turn", usage, content }));
  };
  expect(await tryIt()).toEqual({ failures: 0, results: [ok, ok, ok] });

  const madeUp = "https://example.com/artisan-made-this-up";
  gives([searched(madeUp), ...opened(madeUp), says("It is empty.")], { usage: {} });
  expect(await tryIt()).toEqual({
    failures: 3,
    results: [
      expect.stringContaining("it is failed"),
      expect.stringContaining("what it used is not known"),
      expect.stringContaining("it opened the address"),
    ],
  });

  // The address does not exist, so its site is likely to answer with an error.
  const other = "https://example.com/elsewhere";
  for (const tried of [notOpened(madeUp, "url_not_accessible"), opened(other, madeUp)]) {
    gives([...tried, says("NOT FOUND")]);
    expect((await tryIt()).results[2]).toMatch(/^FAILED/);
  }
  gives([...notOpened(madeUp, "url_not_in_prior_context"), says("NOT FOUND")]);
  expect((await tryIt()).results[2]).toMatch(/^ok/);
  // Then it says nothing about the address.
  answer = (response) => response.writeHead(400).end("{}");
  expect((await tryIt()).results[2]).toMatch(/^FAILED/);
});
