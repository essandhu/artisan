import { randomBytes } from "node:crypto";
import { once } from "node:events";
import http, { type IncomingMessage, type RequestOptions } from "node:http";
import { connect as connectHttp2, type ClientHttp2Session } from "node:http2";
import https from "node:https";
import { createServer, type AddressInfo, type LookupFunction } from "node:net";
import { duplexPair, Readable, type Duplex } from "node:stream";
import { text } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { connect as connectTls } from "node:tls";

import { removeSecrets, type Lookups, type SandboxSpec } from "@artisan/core";
import { anthropicKey, anthropicSignIn, EgressProxy, type Credential } from "@artisan/sandbox";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

import { asBytes, isPublic, onlyPublic } from "../src/egress-proxy.ts";
import { makeCertificate } from "./certificate.ts";
import { MemoryLedger } from "./ledger.ts";

// How the proxy decides, with a server of the test's own as the internet. What a real sandbox can
// reach is tested in docker-provider.test.ts.

const KEY = `not-real-${randomBytes(16).toString("hex")}`;
const chargedTo = { runId: "run-1", attemptId: "attempt-1" };
const MODEL = { name: "model", host: "api.anthropic.com", chargedTo };
const ASK = JSON.stringify({
  ...{ model: "claude-sonnet-5-6", max_tokens: 1000 },
  messages: [{ role: "user", content: "hi" }],
});
const network = (change: Partial<SandboxSpec["network"]> = {}) => ({
  allowedHosts: ["registry.example.com"],
  injectedCredentials: [MODEL],
  ...change,
});

const asked: { request: IncomingMessage; body: string }[] = [];
const lookedUp: string[] = [];
let answer = (_request: IncomingMessage, response: http.ServerResponse) => {
  response.end("answered");
};
const { key, cert } = await makeCertificate(["registry.example.com", "api.anthropic.com"]);
/** How long it leaves a request to count a prompt unread, as a slow connection would. */
let unreadMs = 0;
const outside = https.createServer({ key, cert }, (request, response) => {
  const wait = request.url?.includes("count_tokens") ? unreadMs : 0;
  const read = async () => {
    if (wait > 0) await delay(wait);
    return text(request);
  };
  void read().then(
    (body) => {
      asked.push({ request, body });
      answer(request, response);
    },
    () => undefined,
  );
});
const toOutside: LookupFunction = (host, options, callback) => {
  lookedUp.push(host);
  if (options.all) callback(null, [{ address: "127.0.0.1", family: 4 }]);
  else callback(null, "127.0.0.1", 4);
};

const ledger = new MemoryLedger();
/** What the ledger holds for the only request, once that has ended. */
const cost = () =>
  vi.waitFor(() => {
    const [request, ...others] = [...ledger.requests.values()];
    if (!request?.end || others.length > 0) throw new Error("Not one request that has ended");
    return { ...request.end, max: request.maxMicroUsd, chargedTo: request.chargedTo };
  });
let proxy: EgressProxy;
beforeAll(async () => {
  await once(outside.listen(0, "127.0.0.1"), "listening");
  const { port } = outside.address() as AddressInfo;
  proxy = new EgressProxy({
    credentials: { model: anthropicKey(KEY) },
    ledger,
    outside: { lookup: toOutside, port, ca: cert },
  });
});
afterAll(() => {
  outside.closeAllConnections();
  outside.close();
});

const sessions: ClientHttp2Session[] = [];
const usualAnswer = answer;
afterEach(() => {
  for (const session of sessions.splice(0)) session.destroy();
  asked.length = 0;
  lookedUp.length = 0;
  ledger.requests.clear();
  ledger.refused.length = 0;
  ledger.leftMicroUsd = Infinity;
  vi.restoreAllMocks();
  answer = usualAnswer;
  unreadMs = 0;
});

/** Lays a wire as a sandbox would have, and returns what opens a connection through it. */
function sandbox(given = network(), by = proxy) {
  const [inside, wire] = duplexPair();
  by.serve(wire, given);
  const session = connectHttp2("http://harness", {
    createConnection: () => inside,
    // As in docker-helper.ts.
    maxSessionMemory: 64,
  });
  sessions.push(session);
  return () => asBytes(session.request({ ":method": "POST" }, { endStream: false }));
}
async function send(open: () => Duplex, options: RequestOptions, body = ASK) {
  const request = http.request({ createConnection: open, ...options });
  request.end(body);
  const [response] = (await once(request, "response")) as [IncomingMessage];
  return { status: response.statusCode, headers: response.headers, body: await text(response) };
}
async function tunnel(open: () => Duplex, path: string) {
  const request = http.request({ createConnection: open, method: "CONNECT", path }).end();
  const [response, socket] = (await once(request, "connect")) as [IncomingMessage, Duplex];
  return { status: response.statusCode, socket };
}
const messages = { method: "POST", path: "/model/v1/messages?beta=true" };

it("joins a program to a listed host, without seeing what they say", async () => {
  const { status, socket } = await tunnel(sandbox(), "registry.example.com:443");
  expect(status).toBe(200);
  const servername = "registry.example.com";
  const secured = connectTls({ socket, servername, ca: cert });
  await once(secured, "secureConnect");
  const { body } = await send(
    () => secured,
    { path: "/package", headers: { host: servername } },
    "",
  );
  expect(body).toBe("answered");
  expect(asked.map(({ request }) => request.url)).toEqual(["/package"]);
  expect(JSON.stringify(asked[0]?.request.headers)).not.toContain(KEY);
});

it.each([
  "example.com:443",
  "sub.registry.example.com:443",
  "registry.example.com.evil.test:443",
  "registry.example.com:80",
  "registry.example.com",
  "127.0.0.1:443",
  "1.1.1.1:443",
  "[::1]:443",
  // Sent there, its content would be hidden from the proxy.
  "api.anthropic.com:443",
])("refuses a connection to %s", async (target) => {
  expect((await tunnel(sandbox(), target)).status).toBe(403);
  expect(lookedUp).toEqual([]);
});

it("adds the key to a request that needs it, in place of any the sandbox sent", async () => {
  const headers = {
    "x-api-key": "from-the-sandbox",
    authorization: "Bearer from-the-sandbox",
    cookie: "from=the-sandbox",
    connection: "x-secret-hop",
    "x-secret-hop": "from-the-sandbox",
    "anthropic-version": "2023-06-01",
  };
  answer = (_, response) => {
    response.writeHead(201, { "request-id": "req_1", "set-cookie": "a=b" }).end("done");
  };
  const result = await send(sandbox(), { ...messages, headers });
  expect(result).toMatchObject({ status: 201, body: "done", headers: { "request-id": "req_1" } });
  expect(result.headers).not.toHaveProperty("set-cookie");
  expect(JSON.stringify(result)).not.toContain(KEY);

  const [{ request, body } = {}] = asked;
  expect(request?.url).toBe("/v1/messages?beta=true");
  expect(body).toBe(ASK);
  expect(request?.headers).toMatchObject({
    host: "api.anthropic.com",
    "x-api-key": KEY,
    "anthropic-version": "2023-06-01",
  });
  expect(JSON.stringify(request?.rawHeaders)).not.toContain("the-sandbox");
});

it("passes an answer on piece by piece, as it arrives", async () => {
  let finish = () => {};
  answer = (_, response) => {
    response.write("first");
    finish = () => response.end("last");
  };
  const request = http.request({ createConnection: sandbox(), ...messages }).end(ASK);
  const [response] = (await once(request, "response")) as [IncomingMessage];
  const [piece] = (await once(response, "data")) as [Buffer];
  expect(piece.toString()).toBe("first");
  finish();
  expect(await text(response)).toBe("last");
});

it("ends a request that nobody in the sandbox is waiting for any more", async () => {
  const closed = new Promise<void>((resolve) => {
    answer = (_, response) => {
      response.on("close", resolve).write("first");
    };
  });
  const request = http.request({ createConnection: sandbox(), ...messages }).end(ASK);
  request.on("error", () => undefined);
  await once(request, "response");
  request.destroy();
  await expect(closed).resolves.toBeUndefined();
});

it.each([
  { method: "GET", path: "/model/v1/messages" },
  { method: "POST", path: "/model/v1/messages/batches" },
  { method: "POST", path: "/model/v1/messages/../files" },
  { method: "POST", path: "/model//v1/messages" },
  { method: "POST", path: "/model/v1/%6dessages" },
  { method: "GET", path: "/model/v1/organizations/api_keys" },
  { method: "POST", path: "/v1/messages" },
  { method: "POST", path: "/other/v1/messages" },
  { method: "GET", path: "http://registry.example.com/" },
  { method: "POST", path: "http://api.anthropic.com/v1/messages" },
])("does not send $method $path anywhere", async (options) => {
  expect((await send(sandbox(), options, "")).status).toBe(403);
  expect(asked).toEqual([]);
});

it("adds no key for a sandbox that was not given one", async () => {
  const open = sandbox(network({ injectedCredentials: [] }));
  expect((await send(open, messages)).status).toBe(403);
  expect(asked).toEqual([]);
});

it("says so when a host cannot be reached, and goes on serving", async () => {
  const lookup: LookupFunction = (_host, _options, callback) => {
    callback(new Error("no such host"), "");
  };
  const usual = proxy;
  try {
    proxy = new EgressProxy({
      credentials: { model: anthropicKey(KEY) },
      ledger,
      outside: { lookup },
    });
    const open = sandbox();
    expect((await tunnel(open, "registry.example.com:443")).status).toBe(502);
    expect((await send(open, messages)).status).toBe(502);
    expect((await send(open, messages)).status).toBe(502);
  } finally {
    proxy = usual;
  }
});

it.each([10, 10_000, 1_000_000])("passes on an answer of %i bytes unchanged", async (size) => {
  const sent = "a".repeat(size);
  answer = (_, response) => {
    response.writeHead(200, { "x-long": "b".repeat(2000) }).end(sent);
  };
  const open = sandbox();
  const answers = await Promise.all(Array.from({ length: 20 }, () => send(open, messages)));
  for (const { body, headers } of answers) {
    expect(body === sent).toBe(true);
    expect(headers["x-long"]).toBe("b".repeat(2000));
  }
});

it("does not let connections that are not read hold up the others", async () => {
  answer = (request, response) => {
    response.end(request.headers["x-size"] === "large" ? Buffer.alloc(5e6) : "small");
  };
  const open = sandbox();
  const waiting = Array.from({ length: 20 }, async () => {
    const headers = { "x-size": "large" };
    const request = http.request({ createConnection: open, ...messages, headers }).end(ASK);
    await once(request, "response");
  });
  await Promise.all(waiting);
  expect((await send(open, messages)).body).toBe("small");
});

it("keeps a connection open while hundreds at once are broken off", async () => {
  let finish = () => {};
  answer = (_, response) => {
    response.write("first, ");
    finish = () => response.end("last");
  };
  const open = sandbox();
  const request = http.request({ createConnection: open, ...messages }).end(ASK);
  const [response] = (await once(request, "response")) as [IncomingMessage];
  // More than the thousand that Node allows by default.
  for (let round = 0; round < 6; round++) {
    const closed = Array.from({ length: 400 }, async () => {
      const stream = open();
      setImmediate(() => stream.destroy());
      await once(stream, "close");
    });
    await Promise.all(closed);
  }
  finish();
  expect(await text(response)).toBe("first, last");
});

it("refuses a network that is not what it seems", () => {
  const check = (change: Partial<SandboxSpec["network"]>) => () => {
    proxy.check(network(change));
  };
  expect(check({})).not.toThrow();
  const odd = ["1.1.1.1", "::1", "localhost", "*.example.com", "Example.com", "example.com:80"];
  for (const host of [...odd, "https://example.com", "example.com.", "0x7f.1", ""]) {
    expect(check({ allowedHosts: [host] }), host).toThrow("not a host that can be listed");
  }
  const others = [{ name: "other", host: "api.anthropic.com" }];
  expect(check({ injectedCredentials: others })).toThrow('no credential named "other"');
  const unpaid = [{ name: "model", host: "api.anthropic.com" }];
  expect(check({ injectedCredentials: unpaid })).toThrow("which attempt pays");
  const elsewhere = [{ name: "model", host: "registry.example.com" }];
  expect(check({ injectedCredentials: elsewhere })).toThrow("is for api.anthropic.com");
  expect(check({ allowedHosts: [MODEL.host] })).toThrow("cannot be an allowed host too");
  const unused = { allowedHosts: [MODEL.host], injectedCredentials: [] };
  expect(check(unused)).toThrow("cannot be an allowed host too");
});

it("has its keys removed from everything that is stored", () => {
  expect(removeSecrets(`It printed ${KEY}!`)).toBe("It printed [removed]!");
});

it("tells programs where the proxy is, and gives them no key", () => {
  const variables = proxy.variables(network());
  expect(variables).toMatchObject({
    HTTPS_PROXY: "http://127.0.0.1:3128",
    ANTHROPIC_BASE_URL: "http://127.0.0.1:3128/model",
  });
  expect(JSON.stringify(variables)).not.toContain(KEY);
  expect(proxy.variables(network({ allowedHosts: [], injectedCredentials: [] }))).toEqual({});
});

it.each([
  ["8.8.8.8", true],
  ["2606:4700::1111", true],
  ["127.0.0.1", false],
  ["10.1.2.3", false],
  ["172.20.0.1", false],
  ["192.168.1.1", false],
  ["169.254.169.254", false],
  ["100.64.0.1", false],
  ["0.0.0.0", false],
  ["::1", false],
  ["::ffff:127.0.0.1", false],
  ["64:ff9b::7f00:1", false],
  ["64:ff9b::1", false],
  ["64:ff9b::a9fe:a9fe", false],
  ["64:ff9b:1::808:808", false],
  // How some IPv6 networks reach the public 8.8.8.8.
  ["64:ff9b::808:808", true],
  ["64:ff9b::8.8.8.8", true],
  ["fd00::1", false],
  ["fe80::1", false],
  ["2002:7f00:1::", false],
])("knows whether %s is public", (address, expected) => {
  expect(isPublic(address)).toBe(expected);
});

it("refuses a name if any of its addresses is not public", async () => {
  const look = (all: boolean, ...addresses: string[]) =>
    new Promise((resolve, reject) => {
      const found = addresses.map((address) => ({ address, family: 4 }));
      const lookup = onlyPublic((_host, _options, callback) => {
        if (all) callback(null, found);
        else callback(null, addresses[0] ?? "", 4);
      });
      lookup("example.com", { all }, (error, address) => {
        if (error) reject(error);
        else resolve(address);
      });
    });
  expect(await look(false, "8.8.8.8")).toBe("8.8.8.8");
  expect(await look(true, "8.8.8.8", "8.8.4.4")).toHaveLength(2);
  await expect(look(false, "127.0.0.1")).rejects.toThrow("not public");
  await expect(look(true, "8.8.8.8", "10.0.0.1")).rejects.toThrow("not public");
});

it("passes on that a name cannot be looked up", async () => {
  // A real name server's failure, which comes with no address at all.
  const failed = new Error("no such host");
  const lookup = onlyPublic((_host, _options, callback) => {
    (callback as (error: Error) => void)(failed);
  });
  const told = new Promise((resolve) => {
    lookup("example.com", { all: true }, resolve);
  });
  expect(await told).toBe(failed);
});

const USAGE = {
  ...{ input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000 },
  ...{ cache_creation: { ephemeral_5m_input_tokens: 60, ephemeral_1h_input_tokens: 40 } },
  output_tokens: 1,
};
const event = (type: string, data: object) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
const START = event("message_start", { message: { usage: USAGE } });
const DELTA = event("message_delta", { usage: { output_tokens: 50 } });
const stream = (response: http.ServerResponse) =>
  response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });

it("saves the most a request can cost before it goes out, and then what it did cost", async () => {
  let before: unknown;
  answer = (_, response) => {
    before = structuredClone([...ledger.requests.values()]);
    stream(response).end(START + DELTA + event("message_stop", {}));
  };
  await send(sandbox(), messages);
  // At least the cost of all the output it may write, and of what the API adds to the prompt.
  expect(before).toMatchObject([{ chargedTo, model: "claude-sonnet-5-6" }]);
  expect(before).not.toHaveProperty("0.end");
  const { max, ...ended } = await cost();
  expect(max).toBeGreaterThan(1000 * 10 + 5000 * 2.5);
  expect(max).toBeLessThan(2 * (1000 * 10 + 5000 * 2.5));
  // 10 x $2, 60 x $2.50, 40 x $4, 1,000 x $0.10 and 50 x $10 for each million.
  expect(ended).toEqual({
    chargedTo,
    microUsd: 20 + 150 + 160 + 100 + 500,
    tokens: { input: 10, output: 50, cacheRead: 1000, cacheWrite: 100 },
  });
});

it("counts an answer that does not stream", async () => {
  answer = (_, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ type: "message", usage: USAGE }));
  };
  await send(sandbox(), messages);
  expect((await cost()).microUsd).toBe(20 + 150 + 160 + 100 + 10);
});

it("counts a whole answer as it is, however slowly the sandbox reads it", async () => {
  // Enough to fill every buffer on the way, so that the end waits after the connection has closed.
  const words = event("content_block_delta", { text: "a".repeat(1000) }).repeat(300);
  answer = (_, response) => {
    stream(response).end(START + words + DELTA + event("message_stop", {}));
  };
  const request = http.request({ createConnection: sandbox(), ...messages });
  request.end(ASK);
  const [response] = (await once(request, "response")) as [IncomingMessage];
  await new Promise((done) => setTimeout(done, 200));
  expect(await text(response)).toContain("message_stop");
  expect((await cost()).tokens?.output).toBe(50);
});

it("counts all the output that an answer could have had if it was cut off", async () => {
  answer = (_, response) => {
    stream(response).write(START);
    setTimeout(() => response.destroy(), 50);
  };
  const request = http.request({ createConnection: sandbox(), ...messages }).end(ASK);
  const [response] = (await once(request, "response")) as [IncomingMessage];
  await expect(text(response)).rejects.toThrow();
  const { max, tokens, microUsd } = await cost();
  expect(tokens).toBeUndefined();
  expect(microUsd).toBe(20 + 150 + 160 + 100 + 1000 * 10);
  expect(microUsd).toBeLessThan(max);
});

it("counts the most when nothing says what an answer cost", async () => {
  answer = (_, response) => {
    stream(response).end(event("error", { error: { type: "api_error" } }));
  };
  await send(sandbox(), messages);
  const { microUsd, max } = await cost();
  expect(microUsd).toBe(max);
});

it("counts the most when the model may have been at work before an error", async () => {
  answer = (_, response) => {
    response.writeHead(500).end("{}");
  };
  expect((await send(sandbox(), messages)).status).toBe(500);
  const { microUsd, max } = await cost();
  expect(microUsd).toBe(max);
});

it.each([400, 429, 529])("counts nothing for a request that was turned away with %i", async (n) => {
  answer = (_, response) => {
    response.writeHead(n).end("{}");
  };
  expect((await send(sandbox(), messages)).status).toBe(n);
  expect((await cost()).microUsd).toBe(0);
});

const LONG = JSON.stringify({
  ...{ model: "claude-sonnet-5-6", max_tokens: 1000, stream: true },
  messages: [{ role: "user", content: "a".repeat(100_000) }],
});
/** Counts a prompt as this many tokens, and answers everything else. */
const counts = (tokens: number, status = 200) => {
  answer = (request, response) => {
    if (request.url?.includes("count_tokens")) {
      response.writeHead(status).end(JSON.stringify({ input_tokens: tokens }));
    } else {
      stream(response).end(START + DELTA + event("message_stop", {}));
    }
  };
};
const askedFor = () => asked.map(({ request }) => request.url?.replace(/\?.*/, ""));

it("does not have a request counted that fits in the limit anyway", async () => {
  counts(1);
  expect((await send(sandbox(), messages, LONG)).status).toBe(200);
  expect(askedFor()).toEqual(["/v1/messages"]);
});

it("sends a request that fits once the API has counted its prompt", async () => {
  counts(20_000);
  ledger.leftMicroUsd = 100_000;
  expect((await send(sandbox(), messages, LONG)).status).toBe(200);
  expect(askedFor()).toEqual(["/v1/messages/count_tokens", "/v1/messages"]);
  expect(asked[0]?.request.headers["x-api-key"]).toBe(KEY);
  expect(asked[0]?.body).not.toContain("max_tokens");
  expect((await cost()).max).toBe(Math.ceil((21_000 * 2.5 + 1000 * 10) * 1.1));
  expect(ledger.refused).toEqual([]);
});

/** A proxy that gives the API one second to count a prompt. */
const impatientToCount = () =>
  new EgressProxy({
    credentials: { model: anthropicKey(KEY) },
    ...{ ledger, countMs: 1000 },
    outside: { lookup: toOutside, port: (outside.address() as AddressInfo).port, ca: cert },
  });
/** More than the system takes off the proxy's hands while the API does not read. */
const LARGE = LONG.replace("aaa", "a".repeat(15_000_000));

it("leaves time to send a large request over a slow connection when it is counted", async () => {
  counts(1000);
  unreadMs = 1500;
  ledger.leftMicroUsd = 100_000;
  const { status } = await send(sandbox(network(), impatientToCount()), messages, LARGE);
  expect(status).toBe(200);
  expect(askedFor()).toEqual(["/v1/messages/count_tokens", "/v1/messages"]);
});

it("gives up on a count that the API has all of and does not answer", async () => {
  answer = () => undefined;
  ledger.leftMicroUsd = 100_000;
  const { status } = await send(sandbox(network(), impatientToCount()), messages, LONG);
  expect(status).toBe(529);
  expect(askedFor()).toEqual(["/v1/messages/count_tokens"]);
});

it("stops sending a request to be counted when nobody waits for it any more", async () => {
  ledger.leftMicroUsd = 100_000;
  unreadMs = 60_000;
  const arrived = once(outside, "request") as Promise<[IncomingMessage]>;
  const request = http.request({ createConnection: sandbox(), ...messages });
  request.on("error", () => undefined).end(LARGE);
  const [counted] = await arrived;
  const ended = new Promise((resolve) => {
    counted.on("error", () => undefined).on("close", resolve);
  });
  request.destroy();
  // Time for the proxy to notice, before the API reads the rest.
  await delay(100);
  counted.resume();
  await ended;
  expect(counted.complete).toBe(false);
  expect(ledger.requests.size).toBe(0);
});

it("does not send a request that still does not fit once it is counted, and notes it", async () => {
  counts(90_000);
  ledger.leftMicroUsd = 100_000;
  const refused = await send(sandbox(), messages, LONG);
  expect(refused.status).toBe(400);
  expect(refused.body).toContain("the attempt has $0.1000 left");
  expect(askedFor()).toEqual(["/v1/messages/count_tokens"]);
  expect(ledger.requests.size).toBe(0);
  expect(ledger.refused).toEqual([expect.any(Number)]);
});

it("says why the API could not count a prompt, which does not mean that the limit is used", async () => {
  answer = (_, response) => {
    response.writeHead(400).end('{"error":{"message":"prompt is too long"}}');
  };
  ledger.leftMicroUsd = 100_000;
  const refused = await send(sandbox(), messages, LONG);
  expect(refused.status).toBe(400);
  expect(refused.body).toContain("too long");
  expect(askedFor()).toEqual(["/v1/messages/count_tokens"]);
  expect(ledger.refused).toEqual([]);
});

it("lets a program try again when the prompt could not be counted just now", async () => {
  counts(0, 429);
  ledger.leftMicroUsd = 100_000;
  expect((await send(sandbox(), messages, LONG)).status).toBe(529);
  expect(askedFor()).toEqual(["/v1/messages/count_tokens"]);
  expect(ledger.refused).toEqual([]);
});

it.each([
  ["other_model", 400, "may not use the model claude-sonnet-5-6"],
  ["ended", 400, "has ended"],
  ["wait", 529, "Other requests"],
] as const)("sends nothing when the ledger says %s", async (reason, status, words) => {
  counts(1);
  vi.spyOn(ledger, "start").mockResolvedValue({ isAllowed: false, reason, leftMicroUsd: 5 });
  const refused = await send(sandbox(), messages);
  expect(refused.status).toBe(status);
  expect(refused.body).toContain(words);
  expect(askedFor()).not.toContain("/v1/messages");
  expect(ledger.refused).toEqual([]);
});

/** Breaks off a request once the API has it. Returns what the API can still answer. */
async function abandon(by = proxy) {
  const arrived = new Promise<http.ServerResponse>((resolve) => {
    answer = (_, response) => {
      resolve(response);
    };
  });
  const request = http.request({ createConnection: sandbox(network(), by), ...messages });
  request.on("error", () => undefined).end(LONG);
  const response = await arrived;
  request.destroy();
  // Time for the proxy to notice.
  await new Promise((done) => setTimeout(done, 50));
  return response;
}

it("waits to hear how much was read when a request is abandoned, and then ends it", async () => {
  const response = await abandon();
  const closed = once(response, "close");
  expect(ledger.requests.values().next().value).not.toHaveProperty("end");
  stream(response).write(START);
  await closed;
  const { microUsd, max } = await cost();
  expect(microUsd).toBe(20 + 150 + 160 + 100 + 1000 * 10);
  expect(max).toBeGreaterThan(10 * microUsd);
});

it("counts the most for an abandoned request whose answer never begins", async () => {
  const impatient = new EgressProxy({
    credentials: { model: anthropicKey(KEY) },
    ...{ ledger, beginMs: 100 },
    outside: { lookup: toOutside, port: (outside.address() as AddressInfo).port, ca: cert },
  });
  await abandon(impatient);
  const { microUsd, max } = await cost();
  expect(microUsd).toBe(max);
});

/** A proxy with a sign-in, and a program in place of the `ant` CLI that runs this code. */
const signedIn = (code: string) => {
  const credential: Credential = anthropicSignIn("artisan-test", [
    process.execPath,
    "--eval",
    code,
    "--",
  ]);
  return new EgressProxy({
    credentials: { model: credential },
    ledger,
    outside: { lookup: toOutside, port: (outside.address() as AddressInfo).port, ca: cert },
  });
};

it("asks the ant CLI for the token of each request, and keeps it out of stored text", async () => {
  const open = sandbox(
    network(),
    signedIn(`
      const { ANTHROPIC_PROFILE: profile, ANTHROPIC_API_KEY: key } = process.env;
      const isRight = process.argv.slice(1).join(" ") === "auth print-credentials --access-token";
      if (isRight && !key) console.log("token-for-" + profile + "-" + process.pid);`),
  );
  vi.stubEnv("ANTHROPIC_API_KEY", "not-to-be-used");
  await send(open, messages);
  await send(open, messages);
  vi.unstubAllEnvs();
  const tokens = asked.map(({ request }) => request.headers.authorization ?? "");
  expect(new Set(tokens).size).toBe(2);
  for (const [i, token] of tokens.entries()) {
    expect(token).toMatch(/^Bearer token-for-artisan-test-\d+$/);
    expect(asked[i]?.request.headers).not.toHaveProperty("x-api-key");
    expect(removeSecrets(token)).toBe("Bearer [removed]");
  }
});

it.each([
  ["fails", 'console.log("half-a-token-1234"); process.exit(1)'],
  ["prints something else", 'console.log(JSON.stringify({ token: "half a-token-1234" }))'],
])("sends nothing and tells no token when the ant CLI %s", async (_, code) => {
  const logged = vi.spyOn(console, "error").mockReturnValue();
  const refused = await send(sandbox(network(), signedIn(code)), messages);
  expect(refused.status).toBe(503);
  expect(asked).toEqual([]);
  expect(ledger.requests.size).toBe(0);
  expect(logged).toHaveBeenCalledOnce();
  expect(String(logged.mock.calls[0]?.[1]) + refused.body).not.toContain("a-token");
});

it("does not send a request that it could not save first", async () => {
  vi.spyOn(ledger, "start").mockRejectedValue(new Error("no database"));
  expect((await send(sandbox(), messages)).status).toBe(503);
  expect(asked).toEqual([]);
});

it("refuses requests that nobody pays for, in a sandbox from before that was asked", async () => {
  const unpaid = { name: MODEL.name, host: MODEL.host };
  const open = sandbox(network({ injectedCredentials: [unpaid] }));
  expect((await send(open, messages)).status).toBe(403);
  expect(asked).toEqual([]);
});

it("tells the sandbox why it refuses a request, and sends and counts nothing", async () => {
  const tools = [{ type: "web_search_20260318", name: "web_search" }];
  const body = JSON.stringify({ ...(JSON.parse(ASK) as object), tools });
  const refused = await send(sandbox(), messages, body);
  expect(refused.status).toBe(400);
  expect(refused.body).toContain("web_search_20260318");
  expect(asked).toEqual([]);
  expect(ledger.requests.size).toBe(0);
});

it("counts tokens without counting a cost, under the same rules", async () => {
  const path = "/model/v1/messages/count_tokens";
  const body = { model: "claude-sonnet-5-6", messages: [] };
  expect((await send(sandbox(), { ...messages, path }, JSON.stringify(body))).status).toBe(200);
  const remote = { ...body, mcp_servers: [{ type: "url", url: "https://example.com" }] };
  expect((await send(sandbox(), { ...messages, path }, JSON.stringify(remote))).status).toBe(400);
  expect(asked).toHaveLength(1);
  expect(ledger.requests.size).toBe(0);
});

it("keeps back headers that could charge someone else, or hide the answer", async () => {
  const headers = {
    ...{ "anthropic-workspace-id": "other", "anthropic-user-profile-id": "other" },
    ...{ "anthropic-beta": "effort-2025-11-24", "accept-encoding": "gzip" },
  };
  await send(sandbox(), { ...messages, headers });
  const sent = asked[0]?.request.headers;
  expect(sent).toMatchObject({
    "anthropic-beta": "effort-2025-11-24",
    "accept-encoding": "identity",
  });
  expect(JSON.stringify(sent)).not.toContain("other");
});

it("needs somewhere to keep the cost of a credential", () => {
  expect(() => new EgressProxy({ credentials: { model: anthropicKey(KEY) } })).toThrow("a ledger");
});

it("says why a request is too large, after reading what the sandbox still sends", async () => {
  const refused = await send(sandbox(), messages, "a".repeat(33_000_000));
  expect(refused.status).toBe(400);
  expect(refused.body).toContain("too large");
  expect(ledger.requests.size).toBe(0);
});

it("does not let one sandbox use up the room for the requests of others", async () => {
  const greedy = sandbox();
  const open = Array.from({ length: 5 }, () => {
    const request = http.request({ createConnection: greedy, ...messages });
    const pieces = Readable.from(Array.from({ length: 31 }, () => "a".repeat(1_000_000)));
    pieces.pipe(
      request.on("error", () => undefined),
      { end: false },
    );
    return request;
  });
  const answers = open.map(async (request) => {
    const [response] = (await once(request, "response")) as [IncomingMessage];
    return response.statusCode;
  });
  // Whichever request is one too many is told to try again later.
  expect(await Promise.race(answers)).toBe(529);
  expect((await send(sandbox(), messages)).status).toBe(200);
  for (const request of open) request.destroy();
  await Promise.allSettled(answers);
});

it("holds back large requests until the API has read those before them", async () => {
  // It accepts connections, and never reads what is sent.
  const stuck = createServer({ pauseOnConnect: true });
  await once(stuck.listen(0, "127.0.0.1"), "listening");
  const { port } = stuck.address() as AddressInfo;
  const slow = new EgressProxy({
    credentials: { model: anthropicKey(KEY) },
    ...{ ledger, outside: { lookup: toOutside, port, ca: cert } },
  });
  const open = sandbox(network(), slow);
  const large = ASK.replace("{", `{"stop_sequences":["${"a".repeat(25_000_000)}"],`);
  const statuses: (number | undefined)[] = [];
  const requests = [1, 2, 3].map(() => http.request({ createConnection: open, ...messages }));
  for (const [index, request] of requests.entries()) {
    request.on("error", () => undefined);
    request.on("response", ({ statusCode }) => statuses.push(statusCode));
    request.end(large);
    await vi.waitFor(() => {
      expect(ledger.requests.size + statuses.length).toBe(index + 1);
    }, 5000);
  }
  expect(statuses).toEqual([529]);

  // The room is free again once nobody waits for the first two.
  for (const request of requests) request.destroy();
  await vi.waitFor(() => {
    expect([...ledger.requests.values()].filter(({ end }) => end)).toHaveLength(2);
  }, 5000);
  const last = http.request({ createConnection: open, ...messages });
  last.on("error", () => undefined).end(large);
  await vi.waitFor(() => {
    expect(ledger.requests.size).toBe(3);
  }, 5000);
  last.destroy();
  stuck.close();
});

it("gives up on a request that never arrives in full", async () => {
  const impatient = new EgressProxy({
    credentials: { model: anthropicKey(KEY) },
    ...{ ledger, arrivalMs: 50 },
  });
  const request = http.request({ createConnection: sandbox(network(), impatient), ...messages });
  request.write("{");
  const [response] = (await once(request, "response")) as [IncomingMessage];
  expect(response.statusCode).toBe(408);
  request.destroy();
});

const lookups = { ask: vi.fn<Lookups["ask"]>() };
const withLookups = () =>
  new EgressProxy({ credentials: { model: anthropicKey(KEY) }, ledger, lookups });
const askAt = { method: "POST", path: "/lookup" };

it("has a question answered for the attempt that the sandbox belongs to", async () => {
  const result = { outcome: "refused", reason: "No" } as const;
  lookups.ask.mockResolvedValueOnce(result);
  const open = sandbox(network({ lookupsFor: chargedTo }), withLookups());
  const body = { id: "q-1", question: "Why?", chargedTo: { runId: "other", attemptId: "other" } };
  const { status, body: said } = await send(open, askAt, JSON.stringify(body));
  expect(status).toBe(200);
  expect(JSON.parse(said)).toEqual(result);
  expect(lookups.ask).toHaveBeenCalledExactlyOnceWith({
    ...{ idempotencyKey: "q-1", question: "Why?", chargedTo },
  });
  // Nothing went out from here.
  expect(asked).toEqual([]);
});

it("answers no question from a sandbox that may not ask, or that is not one", async () => {
  lookups.ask.mockClear();
  const good = JSON.stringify({ id: "q-1", question: "Why?" });
  const may = sandbox(network({ lookupsFor: chargedTo }), withLookups());
  expect((await send(sandbox(network(), withLookups()), askAt, good)).status).toBe(403);
  expect((await send(may, { ...askAt, method: "GET" }, "")).status).toBe(403);
  for (const bad of ["", "{}", '{"id":"../x","question":"Why?"}', '{"id":"q","question":1}']) {
    expect((await send(may, askAt, bad)).status, bad).toBe(400);
  }
  const long = JSON.stringify({ id: "q-1", question: "x".repeat(20_000) });
  expect((await send(may, askAt, long)).status).toBe(400);
  expect(lookups.ask).not.toHaveBeenCalled();
});

it("says so when a lookup breaks, without saying how", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  lookups.ask.mockRejectedValueOnce(new Error("the database at 10.0.0.1 is down"));
  const open = sandbox(network({ lookupsFor: chargedTo }), withLookups());
  const { status, body } = await send(open, askAt, '{"id":"q-1","question":"Why?"}');
  expect(status).toBe(503);
  expect(body).not.toContain("10.0.0.1");
});

it("tells a sandbox where to ask only if it may", () => {
  const url = "http://127.0.0.1:3128/lookup";
  const may = network({ lookupsFor: chargedTo });
  expect(withLookups().variables(may)).toMatchObject({ ARTISAN_LOOKUP_URL: url });
  expect(withLookups().variables(network())).not.toHaveProperty("ARTISAN_LOOKUP_URL");
  expect(() => {
    proxy.check(may);
  }).toThrow("cannot look things up");
});
