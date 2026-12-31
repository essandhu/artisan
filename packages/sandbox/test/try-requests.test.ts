import { randomBytes } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import https from "node:https";
import type { AddressInfo, LookupFunction } from "node:net";
import { text } from "node:stream/consumers";

import { afterAll, beforeAll, expect, it } from "vitest";

import { anthropicKey } from "@artisan/sandbox";

import { tryRequests } from "../dev/try-requests.ts";
import { makeCertificate } from "./certificate.ts";

// `pnpm try:model` with a pretend API, so that it works when a person spends money on it.

const KEY = `not-real-${randomBytes(16).toString("hex")}`;
const { key, cert } = await makeCertificate(["api.anthropic.com"]);
let answer: (request: http.IncomingMessage, body: string, response: http.ServerResponse) => void;
const api = https.createServer({ key, cert }, (request, response) => {
  void text(request).then((body) => {
    answer(request, body, response);
  });
});
beforeAll(() => once(api.listen(0, "127.0.0.1"), "listening"));
afterAll(() => {
  api.closeAllConnections();
  api.close();
});

const lookup: LookupFunction = (_host, { all }, callback) => {
  if (all) callback(null, [{ address: "127.0.0.1", family: 4 }]);
  else callback(null, "127.0.0.1", 4);
};
async function run() {
  const lines: string[] = [];
  const { port } = api.address() as AddressInfo;
  const failures = await tryRequests(anthropicKey(KEY), (line) => lines.push(line), {
    lookup,
    port,
    ca: cert,
  });
  return { failures, lines, results: lines.filter((line) => /^(ok|FAILED):/.test(line)) };
}

const usage = {
  ...{ input_tokens: 12, output_tokens: 1 },
  ...{ cache_read_input_tokens: 3, cache_creation_input_tokens: 4 },
};
const works: typeof answer = (request, body, response) => {
  if (request.url?.includes("count_tokens")) {
    response.end('{"input_tokens":3}');
  } else if (!body.includes('"stream":true')) {
    response.setHeader("content-type", "application/json").end(JSON.stringify({ usage }));
  } else {
    const parts = {
      message_start: { message: { usage } },
      message_delta: { usage: { output_tokens: 9 } },
      message_stop: {},
    };
    response.setHeader("content-type", "text/event-stream");
    for (const [name, data] of Object.entries(parts)) {
      response.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
    }
    response.end();
  }
};

it("compares every request with what the API counted", async () => {
  answer = works;
  const { failures, results, lines } = await run();
  expect(results.filter((line) => !line.startsWith("ok"))).toEqual([]);
  expect(results).toHaveLength(10);
  expect(failures).toBe(0);
  expect(lines.at(-1)).toMatch(/^0 of 10 failed/);
});

it("says why a request failed and goes on with the next, without ever printing the key", async () => {
  let count = 0;
  answer = (request, body, response) => {
    count++;
    if (count === 1) {
      response.writeHead(401).end(`invalid key ${String(request.headers["x-api-key"])}`);
    } else if (count === 2) {
      request.socket.destroy();
    } else {
      works(request, body, response);
    }
  };
  const { failures, results, lines } = await run();
  expect(failures).toBe(2);
  expect(results).toHaveLength(10);
  expect(results[0]).toContain("status 401: invalid key");
  expect(results[1]).toMatch(/^FAILED: an answer in parts .*502/);
  expect(lines.join("\n")).not.toContain(KEY);
});
