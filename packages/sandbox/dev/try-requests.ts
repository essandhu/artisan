import { connect, type ClientHttp2Session } from "node:http2";
import http from "node:http";
import { duplexPair } from "node:stream";

import { removeSecrets } from "@artisan/core";

import { asBytes, type EgressProxyOptions } from "../src/egress-proxy.ts";
import { EgressProxy, type Credential } from "../src/index.ts";
import { MemoryLedger } from "../test/ledger.ts";

/**
 * Sends a few short requests to Claude Haiku 5.5 through the proxy, and compares what the proxy
 * measured with what the API says it counted. Returns how many were not as they should be. This
 * spends real tokens, less than a cent in all, unless `outside` leads to a pretend API.
 */
export async function tryRequests(
  credential: Credential,
  write: (line: string) => void,
  outside: EgressProxyOptions["outside"] = {},
): Promise<number> {
  // The proxy adds its key to what this takes out.
  const print = (line: string) => {
    write(removeSecrets(line));
  };
  const ledger = new MemoryLedger();
  const proxy = new EgressProxy({ credentials: { model: credential }, ledger, outside });
  const [inside, wire] = duplexPair();
  proxy.serve(wire, {
    allowedHosts: [],
    injectedCredentials: [
      {
        name: "model",
        host: "api.anthropic.com",
        chargedTo: { runId: "try", attemptId: "try" },
      },
    ],
  });
  const session = connect("http://harness", { createConnection: () => inside });
  // Each request that it breaks says so itself.
  session.on("error", () => undefined);

  const user = (content: unknown) => [{ role: "user", content }];
  const ask = { model: "claude-haiku-5-5", max_tokens: 1024, messages: user("Say only: hi") };
  const weather = {
    name: "weather",
    description: "The weather in a city",
    input_schema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
  };
  // Long enough for the API to keep it.
  const long = "The quick brown fox jumps over the lazy dog. ".repeat(700);
  const kept = (ttl: string) => ({
    ...ask,
    stream: true,
    system: [{ type: "text", text: `${ttl} ${long}`, cache_control: { type: "ephemeral", ttl } }],
  });
  const pixel =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const image = {
    type: "image",
    source: { type: "base64", media_type: "image/png", data: pixel },
  };

  /** `counted` is false for what must cost nothing. */
  const tries: {
    name: string;
    body: object;
    path?: string;
    status?: number;
    counted?: false;
    /** What the attempt has left, if that is too little for the size of the prompt. */
    leftMicroUsd?: number;
  }[] = [
    { name: "a whole answer", body: ask },
    { name: "an answer in parts", body: { ...ask, stream: true } },
    {
      name: "a tool",
      body: { ...ask, stream: true, tools: [weather], messages: user("Weather in Oslo?") },
    },
    {
      name: "an image",
      body: { ...ask, messages: user([image, { type: "text", text: "Say only: seen" }]) },
    },
    { name: "text kept for 5 minutes", body: kept("5m") },
    { name: "the same text again", body: kept("5m") },
    { name: "text kept for an hour", body: kept("1h") },
    { name: "text that is counted first", body: kept("5m"), leftMicroUsd: 3000 },
    {
      name: "counting tokens",
      path: "/v1/messages/count_tokens",
      body: { model: ask.model, messages: ask.messages },
      counted: false,
    },
    {
      name: "web search, which is refused",
      body: { ...ask, tools: [{ type: "web_search_20250305", name: "web_search" }] },
      status: 400,
      counted: false,
    },
  ];

  let failures = 0;
  let total = 0;
  for (const one of tries) {
    const { name, body, path = "/v1/messages", status = 200, counted = true } = one;
    ledger.leftMicroUsd = one.leftMicroUsd ?? Infinity;
    const before = ledger.requests.size;
    let answer: Answer;
    try {
      answer = await send(session, path, body);
    } catch (error) {
      failures++;
      print(
        `FAILED: ${name}  no answer: ${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }
    // The proxy may still be saving the cost when the last byte of the answer is here.
    await new Promise((done) => setTimeout(done, 100));
    const measured = [...ledger.requests.values()].slice(before);
    const problems: string[] = [];
    if (answer.status !== status) problems.push(`status ${String(answer.status)}: ${answer.text}`);
    if (!counted && measured.length > 0) problems.push("it was counted");
    if (counted && answer.status === status) {
      const [request] = measured;
      const usage = usageIn(answer.text);
      const says = {
        input: Number(usage["input_tokens"]),
        output: Number(usage["output_tokens"]),
        cacheRead: Number(usage["cache_read_input_tokens"] ?? 0),
        cacheWrite: Number(usage["cache_creation_input_tokens"] ?? 0),
      };
      const cost = request?.end?.microUsd ?? NaN;
      const most = request?.maxMicroUsd ?? 0;
      print(`  the API: ${JSON.stringify(usage)}`);
      print(`  the proxy: ${JSON.stringify(request?.end)}, at most ${String(most)}`);
      const tokens = request?.end?.tokens;
      for (const [kind, count] of Object.entries(says)) {
        if (tokens?.[kind as keyof typeof says] !== count) problems.push(`${kind} differs`);
      }
      if (!(cost > 0 && cost <= most)) problems.push("the cost is not right");
      total += cost;
    }
    if (problems.length > 0) failures++;
    print(`${problems.length > 0 ? "FAILED" : "ok"}: ${name}  ${problems.join(", ")}`);
  }
  print(
    `${String(failures)} of ${String(tries.length)} failed. It cost $${(total / 1e6).toFixed(6)}.`,
  );
  session.destroy();
  wire.destroy();
  return failures;
}

interface Answer {
  status: number;
  text: string;
}

function send(session: ClientHttp2Session, path: string, body: object): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const request = http.request({
      // Without this, some versions of Node send other text than what was written.
      createConnection: () => asBytes(session.request({ ":method": "POST" }, { endStream: false })),
      method: "POST",
      path: `/model${path}`,
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
    });
    request.on("error", reject);
    request.on("response", (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (part: string) => (text += part));
      response.on("error", reject);
      response.on("end", () => {
        resolve({ status: response.statusCode ?? 0, text });
      });
    });
    request.end(JSON.stringify(body));
  });
}

/** What the API says it counted. In an answer in parts, a later count replaces an earlier one. */
function usageIn(text: string): Record<string, unknown> {
  type Part = { usage?: object; message?: { usage?: object } };
  if (text.startsWith("{")) return { ...(JSON.parse(text) as Part).usage };
  const usage: Record<string, unknown> = {};
  for (const line of text.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const part = JSON.parse(line.slice(6)) as Part;
    Object.assign(usage, part.message?.usage ?? part.usage);
  }
  return usage;
}
