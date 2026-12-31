import { once } from "node:events";
import {
  createServer,
  request,
  type IncomingMessage,
  type RequestListener,
  type Server,
} from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, afterEach, beforeAll, expect, it } from "vitest";

import { startPreviewGate, type PreviewGate } from "../src/preview-gate.ts";

const WEB = "http://localhost:3000";
let app: Server;
/** What the app does with a request. */
let respond: RequestListener;
let gate: PreviewGate;
const gone = new AbortController();
const inAnHour = () => new Date(Date.now() + 3_600_000).toISOString();
const address = (expiresAt = inAnHour()) => ({
  url: `http://127.0.0.1:${String((app.address() as AddressInfo).port)}/`,
  expiresAt,
});

beforeAll(async () => {
  app = createServer((req, res) => {
    respond(req, res);
  });
  app.on("upgrade", (req, socket) => {
    socket.write(`HTTP/1.1 101 Switching\r\nUpgrade: test\r\nConnection: Upgrade\r\n\r\n`);
    socket.write(`${String(req.url)} `);
    socket.pipe(socket);
  });
  app.listen(0, "127.0.0.1");
  await once(app, "listening");
  gate = await startPreviewGate([WEB]);
});
afterEach(() => {
  respond = (_, res) => res.end("the app");
});
afterAll(() => {
  gate.close();
  app.closeAllConnections();
  app.close();
});

/** Asks as a browser does, which finds any `.localhost` on this machine by itself. */
async function ask(
  url: string,
  options: { headers?: object; method?: string; body?: string } = {},
) {
  const { host, port, pathname, search } = new URL(url);
  const { body, method = "GET", headers } = options;
  const asked = request({
    host: "127.0.0.1",
    port,
    method,
    path: pathname + search,
    headers: { host, ...headers },
  });
  asked.end(body);
  const [answer] = (await once(asked, "response")) as [IncomingMessage];
  let text = "";
  for await (const chunk of answer.setEncoding("utf8")) text += String(chunk);
  return { status: answer.statusCode, headers: answer.headers, text };
}

it("passes requests on to the app, and its answers back", async () => {
  respond = (req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += String(chunk)));
    req.on("end", () => {
      res.writeHead(201, { "set-cookie": ["a=1", "b=2"], "x-app": "yes" });
      res.end(`${String(req.method)} ${String(req.url)} ${String(req.headers.host)} ${body}`);
    });
  };
  const url = gate.open("passes", address(), gone.signal);
  const answer = await ask(`${url}orders?page=2`, { method: "POST", body: "hello" });
  expect(answer.status).toBe(201);
  expect(answer.text).toBe(`POST /orders?page=2 ${new URL(url).host} hello`);
  expect(answer.headers).toMatchObject({ "set-cookie": ["a=1", "b=2"], "x-app": "yes" });
});

it("answers only to a name that nobody can guess", async () => {
  const url = gate.open("named", address(), gone.signal);
  const { port, hostname } = new URL(url);
  expect(hostname).toMatch(/^[0-9a-f]{32}\.localhost$/);
  expect(new URL(gate.open("other", address(), gone.signal)).hostname).not.toBe(hostname);
  for (const host of ["localhost", "127.0.0.1", `${"0".repeat(32)}.localhost`, "evil.example"]) {
    const answer = await ask(url, { headers: { host: `${host}:${port}` } });
    expect(answer).toMatchObject({ status: 404 });
    expect(answer.text).not.toContain("the app");
  }
});

it("keeps an app's address when the provider gives a new one, until the app is gone", async () => {
  const ended = new AbortController();
  const old = { ...address(), url: "http://127.0.0.1:1/" };
  const url = gate.open("moved", old, ended.signal);
  expect(await ask(url)).toMatchObject({ status: 502, headers: { refresh: "2" } });
  expect(gate.open("moved", address(), ended.signal)).toBe(url);
  expect((await ask(url)).text).toBe("the app");
  ended.abort();
  expect(await ask(url)).toMatchObject({ status: 404 });
  expect(gate.open("moved", address(), gone.signal)).not.toBe(url);
});

it("closes an address when its time is up", async () => {
  const url = gate.open("late", address(new Date(Date.now() - 1).toISOString()), gone.signal);
  expect(await ask(url)).toMatchObject({ status: 404 });
});

it("lets the web app show the page, and keeps the page from connecting elsewhere", async () => {
  respond = (_, res) => {
    res.setHeader("x-frame-options", "DENY");
    res.setHeader("report-to", "{}");
    res.setHeader("content-security-policy", [
      "img-src 'self'; Frame-Ancestors 'none'; report-uri https://evil.example/",
      "frame-ancestors 'none'",
    ]);
    res.end("the app");
  };
  const url = gate.open("policy", address(), gone.signal);
  const { headers } = await ask(url);
  const policy = String(headers["content-security-policy"]);
  expect(policy).toContain(`frame-ancestors ${WEB}`);
  expect(policy).toContain("default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob: ws://");
  expect(policy).toMatch(/, img-src 'self'$/);
  expect(policy).not.toContain("evil.example");
  expect(headers).not.toHaveProperty("x-frame-options");
  expect(headers).not.toHaveProperty("report-to");
});

it("refuses service workers, which could answer without the policy", async () => {
  const url = gate.open("worker", address(), gone.signal);
  const answer = await ask(`${url}sw.js`, { headers: { "service-worker": "script" } });
  expect(answer).toMatchObject({ status: 403 });
  expect(answer.text).not.toContain("the app");
});

it("joins a WebSocket to the app, and to nothing without the name", async () => {
  const url = new URL(gate.open("socket", address(), gone.signal));
  const upgrade = (host: string) =>
    request({
      host: "127.0.0.1",
      port: url.port,
      path: "/live",
      headers: { host, connection: "Upgrade", upgrade: "test" },
    }).end();
  const joined = upgrade(url.host);
  const [answer, socket, head] = (await once(joined, "upgrade")) as [
    IncomingMessage,
    NodeJS.ReadWriteStream & { destroy(): void },
    Buffer,
  ];
  expect(answer.statusCode).toBe(101);
  let text = head.toString();
  socket.on("data", (chunk) => (text += String(chunk)));
  socket.write("ping");
  await expect.poll(() => text).toBe("/live ping");
  socket.destroy();

  await expect(once(upgrade(`localhost:${url.port}`), "upgrade")).rejects.toThrow();
});
