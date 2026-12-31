import { expect, it, vi } from "vitest";

import {
  checkRequest,
  CostReader,
  RefusedRequest,
  toCount,
  withCount,
} from "../src/model-requests.ts";

// Which requests to a model may be sent, and what they cost. How they are sent is tested in
// egress-proxy.test.ts.

const ephemeral = { type: "ephemeral" };
const PIXEL = { type: "base64", media_type: "image/png", data: "aGk=" };
const check = (change: object = {}, options = {}) =>
  checkRequest(
    Buffer.from(
      JSON.stringify({
        ...{ model: "claude-sonnet-5-6", max_tokens: 1000 },
        messages: [{ role: "user", content: "hi" }],
        ...change,
      }),
    ),
    options,
  );
const says = (...content: object[]) => ({ messages: [{ role: "user", content }] });

/** What version 0.3.358 of the Claude Agent SDK sent, with shorter text. */
const FROM_AGENT_SDK = {
  max_tokens: 128_000,
  metadata: { user_id: "{}" },
  thinking: { type: "adaptive", display: "updates" },
  context_management: { edits: [{ type: "clear_thinking_20251015", keep: "all" }] },
  output_config: { effort: "medium" },
  stream: true,
  tools: [
    { name: "Bash", description: "Runs", input_schema: { type: "object" }, defer_loading: true },
  ],
  system: [{ type: "text", text: "You are", cache_control: ephemeral }],
  messages: [
    { role: "user", content: [{ type: "text", text: "Look at https://example.com" }] },
    { role: "system", output_config: { effort: "low" } },
    {
      role: "system",
      content: [{ type: "tool_addition", tool: { type: "tool_reference", name: "Bash" } }],
    },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "", signature: "c2ln" },
        // What a tool is asked to do is not the proxy's concern.
        { type: "tool_use", id: "t", name: "Bash", input: { type: "url", url: "https://a.test" } },
      ],
    },
    {
      role: "user",
      content: [
        {
          ...{ type: "tool_result", tool_use_id: "t", is_error: false, cache_control: ephemeral },
          content: [
            { type: "image", source: PIXEL },
            { type: "tool_reference", tool_name: "Bash" },
          ],
        },
      ],
    },
  ],
};

it("allows what the Claude Agent SDK sends, and sends the same on", () => {
  const { body } = check(FROM_AGENT_SDK);
  expect(JSON.parse(body)).toEqual({ model: "claude-sonnet-5-6", ...FROM_AGENT_SDK });
});

const URL_SOURCE = { type: "url", url: "https://example.com/a" };
const REMOTE_TOOL = { type: "web_fetch_20260318", name: "web_fetch" };
const inResult = (...content: object[]) => says({ type: "tool_result", tool_use_id: "t", content });

it.each<[string, object]>([
  ["web search", { tools: [{ type: "web_search_20250305", name: "web_search" }] }],
  ["web fetch", { tools: [REMOTE_TOOL] }],
  ["hosted code execution", { tools: [{ type: "code_execution_20260521", name: "run" }] }],
  ["an advisor, which is another model", { tools: [{ type: "advisor_20260301", name: "ask" }] }],
  ["a tool of a kind nobody knows yet", { tools: [{ type: "new_20270101", name: "new" }] }],
  ["remote MCP servers", { mcp_servers: [{ type: "url", url: "https://example.com" }] }],
  ["a remote MCP server's tools", { tools: [{ type: "mcp_toolset", mcp_server_name: "a" }] }],
  [
    "a remote tool added in a message",
    says({ type: "tool_addition", tool: { type: "tool_definition", definition: REMOTE_TOOL } }),
  ],
  ["an image at an address", says({ type: "image", source: URL_SOURCE })],
  ["a file at an address", says({ type: "document", source: URL_SOURCE })],
  ["a stored file", says({ type: "document", source: { type: "file", file_id: "file_1" } })],
  ["an image at an address, in a tool's result", inResult({ type: "image", source: URL_SOURCE })],
  [
    "an image at an address, in a document",
    says({
      type: "document",
      source: { type: "content", content: [{ type: "image", source: URL_SOURCE }] },
    }),
  ],
  [
    "an image at an address, in the system prompt",
    { system: [{ type: "image", source: URL_SOURCE }] },
  ],
  ["content of a kind nobody knows yet", says({ type: "new", url: "https://example.com" })],
  ["a hosted container", { container: "container_1" }],
  ["fast mode", { speed: "fast" }],
  ["a region that costs more", { inference_geo: "us" }],
  ["another model to fall back on", { fallbacks: [{ model: "claude-opus-5-6" }] }],
  ["a conversation that the API keeps", { thread: { type: "continue", id: "msg_1" } }],
  [
    "a summary, which is a second request",
    { context_management: { edits: [{ type: "compact_20260112" }] } },
  ],
  [
    "context edits of a kind nobody knows yet",
    { context_management: { edits: [{ type: "clear_new_20270101" }] } },
  ],
  ["an unknown option inside another", { context_management: { edits: [], new_option: true } }],
  ["an unknown option for thinking", { thinking: { type: "adaptive", new_option: true } }],
  ["someone else to bill", { billing_policy: { type: "billing_policy", bill_to: "user_profile" } }],
  ["an option nobody knows yet", { new_option: true }],
  ["one inside a message", { messages: [{ role: "user", content: "hi", new_option: true }] }],
  ["one inside content", says({ type: "text", text: "hi", source: URL_SOURCE })],
  ["one inside a tool", { tools: [{ name: "a", input_schema: {}, url: "https://example.com" }] }],
  ["one inside an image", says({ type: "image", source: { ...PIXEL, url: "https://a.test" } })],
  [
    "a remote server's tool, taken away in a message",
    says({
      type: "tool_removal",
      tool: { type: "mcp_tool_reference", name: "a", server_name: "b" },
    }),
  ],
  ["a model with no known price", { model: "claude-unknown-9" }],
  ["a model whose name is not text", { model: ["claude-sonnet-5-6"] }],
  ["no limit on the output", { max_tokens: undefined }],
  ["a negative limit", { max_tokens: -1 }],
  ["a limit above what a model can write", { max_tokens: 128_001 }],
  ["messages that are not a list", { messages: { 0: "hi" } }],
])("refuses %s", (_, change) => {
  expect(() => check(change)).toThrow(RefusedRequest);
});

it("refuses what is not JSON, or is nested too deeply to look through", () => {
  expect(() => checkRequest(Buffer.from("model=any"))).toThrow(RefusedRequest);
  const start = '{"type":"tool_result","tool_use_id":"a","content":[';
  const inside = `${start.repeat(5e4)}${"]}".repeat(5e4)}`;
  const deep = `{"model":"claude-sonnet-5-6","max_tokens":1,"messages":[{"role":"user","content":[${inside}]}]}`;
  expect(() => checkRequest(Buffer.from(deep))).toThrow(RefusedRequest);
});

it.each([
  ["list", "{},"],
  ["object", '"a":1,'],
])("refuses a %s with millions of values without reading them all", (kind, value) => {
  const many = value.repeat(5e6).slice(0, -1);
  const input = kind === "list" ? `[${many}]` : `{${many}}`;
  const parsing = vi.spyOn(JSON, "parse");
  expect(() => checkRequest(Buffer.from(`{"metadata":${input}}`))).toThrow("too many values");
  expect(parsing).not.toHaveBeenCalled();
  parsing.mockRestore();
});

it("counts a tool again each time that a request refers to it", () => {
  const large = { name: "large", description: "a".repeat(10_000), input_schema: {} };
  const most = (...content: object[]) => check({ tools: [large], ...says(...content) }).maxMicroUsd;
  const none = most();
  // Sonnet's price for keeping each byte, in a region that costs more.
  const once = 10_000 * 2.5 * 1.1;
  const reference = { type: "tool_reference", tool_name: "large" };
  expect(most(reference, reference) - none).toBeGreaterThan(2 * once);
  const result = { type: "tool_result", tool_use_id: "t", content: [reference] };
  expect(most(result) - none).toBeGreaterThan(once);
  const added = { type: "tool_addition", tool: { type: "tool_reference", name: "large" } };
  expect(most(added) - none).toBeGreaterThan(once);
  // A name that it does not define could stand for any of its tools.
  expect(most({ ...reference, tool_name: "other" }) - none).toBeGreaterThan(once);
});

it("counts all that the API says it read before it was cut off, even if that is unexpected", () => {
  const { maxMicroUsd, ...request } = check();
  const reader = new CostReader({ ...request, maxMicroUsd }, "text/event-stream");
  const message = { usage: { input_tokens: 500_000, output_tokens: 1 } };
  reader.add(Buffer.from(`event: message_start\ndata: ${JSON.stringify({ message })}\n\n`));
  expect(maxMicroUsd).toBeLessThan(1_000_000);
  expect(reader.cost(false).microUsd).toBe(500_000 * 2 + 1000 * 10);
});

it("does not take text for values", () => {
  const text = 'a, "b", [c], {d} \\ '.repeat(100_000);
  expect(JSON.parse(check(says({ type: "text", text })).body)).toMatchObject(
    says({ type: "text", text }),
  );
});

it("sends only what it checked when a name appears twice", () => {
  const twice =
    '{"model":"claude-opus-5-6","model":"claude-haiku-5-5","max_tokens":1,"messages":[]}';
  const { body, model } = checkRequest(Buffer.from(twice));
  expect(model).toBe("claude-haiku-5-5");
  expect(body).not.toContain("opus");
});

it("knows the most a request can cost", () => {
  const most = (change: object) => check(change).maxMicroUsd;
  const text = "a".repeat(100_000);
  const small = most({});
  // Each byte may be a token, at the price of keeping it, in a region that costs more.
  const short = most(says({ type: "text", text }));
  expect(short - small).toBeGreaterThanOrEqual(100_000 * 2.5 * 1.1);
  expect(short - small).toBeLessThan(100_000 * 2.6 * 1.1);
  // Keeping it for an hour costs more, and so might a time that nobody knows yet.
  for (const ttl of ["1h", "1d"]) {
    const kept = most(says({ type: "text", text, cache_control: { ...ephemeral, ttl } }));
    expect(kept - small).toBeGreaterThanOrEqual(100_000 * 4 * 1.1);
  }
  expect(
    most(says({ type: "text", text, cache_control: { ...ephemeral, ttl: "5m" } })) - short,
  ).toBeLessThan(1000);
  expect(most({ max_tokens: 2000 }) - small).toBe(1000 * 10 * 1.1);
  // An image costs the same however small its file is.
  const image = { type: "image", source: PIXEL };
  expect(most(inResult(image, image)) - most(inResult(image))).toBeGreaterThan(4784 * 2.5 * 1.1);
  // A few bytes of a PDF can hold any amount of text.
  const source = { type: "base64", media_type: "application/pdf", data: "aGk=" };
  expect(most(says({ type: "document", source }))).toBe((1_000_000 * 2.5 + 1000 * 10) * 1.1);
  // Haiku costs five times as much after 100,000 tokens.
  const haiku = { model: "claude-haiku-5-5", max_tokens: 0 };
  expect(most({ ...haiku, ...says({ type: "text", text }) })).toBeGreaterThan(
    100_000 * 0.625 * 1.1,
  );
  expect(check({}, { isCount: true }).maxMicroUsd).toBe(0);
});

it("goes by the API's count of a prompt, and a little more, when that is less", () => {
  const long = check(says({ type: "text", text: "a".repeat(100_000) }));
  expect(withCount(long, 20_000).maxMicroUsd).toBe(Math.ceil((21_000 * 2.5 + 1000 * 10) * 1.1));
  expect(withCount(long, 900_000)).toEqual(long);
});

it("has the API count all that makes a prompt longer, and nothing else", () => {
  const counted = JSON.parse(toCount(check(FROM_AGENT_SDK))) as object;
  expect(Object.keys(counted).sort()).toEqual([
    // The count is then of what is left after the API clears old content.
    "context_management",
    "messages",
    "model",
    "output_config",
    "system",
    "thinking",
    "tools",
  ]);
  expect(counted).toMatchObject({ messages: FROM_AGENT_SDK.messages, tools: FROM_AGENT_SDK.tools });
});

const usage = {
  ...{ input_tokens: 1000, output_tokens: 100 },
  ...{ cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
};
function cost(change: object, model = "claude-sonnet-5-6") {
  const reader = new CostReader({
    model,
    maxMicroUsd: 9999,
    maxOutputTokens: 1000,
    isKeptLong: false,
  });
  reader.add(Buffer.from(JSON.stringify({ usage: { ...usage, ...change } })));
  return reader.cost(true).microUsd;
}

it("works out a cost from the tokens that the API counted", () => {
  expect(cost({})).toBe(1000 * 2 + 100 * 10);
  expect(cost({ service_tier: "standard", speed: "standard", inference_geo: "global" })).toBe(3000);
  expect(cost({ inference_geo: "us" })).toBe(3300);
  // Without word of how long it is kept, the dearer price.
  expect(cost({ cache_creation_input_tokens: 100 })).toBe(3000 + 400);
  expect(cost({ iterations: [{ type: "message" }] })).toBe(3000);
  // All of the prompt decides which price Haiku has, also what came from the cache.
  const haiku = "claude-haiku-5-5";
  expect(cost({ cache_read_input_tokens: 99_000 }, haiku)).toBe(100 + 50 + 990);
  expect(cost({ cache_read_input_tokens: 99_001 }, haiku)).toBe(Math.ceil(500 + 250 + 4950.05));
  // Never rounded down.
  expect(cost({ input_tokens: 1, output_tokens: 0 }, haiku)).toBe(1);
});

it.each([
  { server_tool_use: { web_search_requests: 1 } },
  { speed: "fast" },
  { iterations: [{ type: "message" }, { type: "compaction" }] },
  { input_tokens: null },
  { output_tokens: -1 },
])("counts the most for an answer with a cost it does not know: %j", (change) => {
  expect(cost(change)).toBe(9999);
});

it("reads a streamed answer however it is cut into pieces", () => {
  const events = [
    `event: message_start\ndata: ${JSON.stringify({ message: { usage } })}\n\n`,
    // Text that looks like an event, inside one.
    `event: content_block_delta\ndata: ${JSON.stringify({ text: 'é\nevent: message_stop\ndata: {"usage":1}' })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ usage: { output_tokens: 200 } })}\n\n`,
    `event: message_stop\ndata: {}\n\n`,
  ];
  for (const lineEnd of ["\n", "\r\n"]) {
    const bytes = Buffer.from(events.join("").replaceAll("\n", lineEnd));
    for (const size of [1, 7, bytes.length]) {
      const limits = {
        ...{ model: "claude-sonnet-5-6", maxMicroUsd: 99_999 },
        ...{ maxOutputTokens: 1000, isKeptLong: false },
      };
      const reader = new CostReader(limits, "text/event-stream");
      for (let at = 0; at < bytes.length; at += size) reader.add(bytes.subarray(at, at + size));
      expect(reader.cost(false)).toEqual({
        microUsd: 1000 * 2 + 200 * 10,
        tokens: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0 },
      });
    }
  }
});
