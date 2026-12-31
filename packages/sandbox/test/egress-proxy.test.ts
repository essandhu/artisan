import { randomBytes } from "node:crypto";
import { once } from "node:events";
import http, { type IncomingMessage, type RequestOptions } from "node:http";
import { connect as connectHttp2, type ClientHttp2Session } from "node:http2";
import https from "node:https";
import type { AddressInfo, LookupFunction } from "node:net";
import { duplexPair, type Duplex } from "node:stream";
import { text } from "node:stream/consumers";
import { connect as connectTls } from "node:tls";

import { removeSecrets, type SandboxSpec } from "@artisan/core";
import { anthropicKey, EgressProxy } from "@artisan/sandbox";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";

import { asBytes, isPublic, onlyPublic } from "../src/egress-proxy.ts";
import { makeCertificate } from "./certificate.ts";

// How the proxy decides, with a server of the test's own as the internet. What a real sandbox can
// reach is tested in docker-provider.test.ts.

const KEY = `not-real-${randomBytes(16).toString("hex")}`;
const MODEL = { name: "model", host: "api.anthropic.com" };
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
const outside = https.createServer({ key, cert }, (request, response) => {
  void text(request).then(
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

let proxy: EgressProxy;
beforeAll(async () => {
  await once(outside.listen(0, "127.0.0.1"), "listening");
  const { port } = outside.address() as AddressInfo;
  proxy = new EgressProxy({
    credentials: { model: anthropicKey(KEY) },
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
  answer = usualAnswer;
});

/** Lays a wire as a sandbox would have, and returns what opens a connection through it. */
function sandbox(given = network()) {
  const [inside, wire] = duplexPair();
  proxy.serve(wire, given);
  const session = connectHttp2("http://harness", { createConnection: () => inside });
  sessions.push(session);
  return () => asBytes(session.request({ ":method": "POST" }, { endStream: false }));
}
async function send(open: () => Duplex, options: RequestOptions, body = "") {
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
  const { body } = await send(() => secured, { path: "/package", headers: { host: servername } });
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
  const result = await send(sandbox(), { ...messages, headers }, '{"model":"any"}');
  expect(result).toMatchObject({ status: 201, body: "done", headers: { "request-id": "req_1" } });
  expect(result.headers).not.toHaveProperty("set-cookie");
  expect(JSON.stringify(result)).not.toContain(KEY);

  const [{ request, body } = {}] = asked;
  expect(request?.url).toBe("/v1/messages?beta=true");
  expect(body).toBe('{"model":"any"}');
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
  const request = http.request({ createConnection: sandbox(), ...messages }).end();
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
  const request = http.request({ createConnection: sandbox(), ...messages }).end();
  request.on("error", () => undefined);
  await once(request, "response");
  request.destroy();
  await closed;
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
  expect((await send(sandbox(), options)).status).toBe(403);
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
    proxy = new EgressProxy({ credentials: { model: anthropicKey(KEY) }, outside: { lookup } });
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
    const request = http.request({ createConnection: open, ...messages, headers }).end();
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
  const request = http.request({ createConnection: open, ...messages }).end();
  const [response] = (await once(request, "response")) as [IncomingMessage];
  for (let round = 0; round < 20; round++) {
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
