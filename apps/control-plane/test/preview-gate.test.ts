import { once } from "node:events";
import {
  createServer,
  request,
  type IncomingMessage,
  type RequestListener,
  type Server,
} from "node:http";
import { createServer as createSocketServer, type AddressInfo } from "node:net";

import { afterAll, afterEach, beforeAll, expect, it } from "vitest";

import { createPreviewGate } from "../src/preview-gate.ts";

const WEB = "http://localhost:3000";
let app: Server;
/** What the app does with a request. */
let respond: RequestListener;
const previews = createPreviewGate([WEB]);
const server = createServer((req, res) => {
  if (!previews.answer(req, res)) res.writeHead(421).end("not a preview");
}).on("upgrade", (req, socket, head) => {
  previews.join(req, socket, head);
});
const gate = {
  open: (...door: Parameters<typeof previews.open>) =>
    `http://${previews.open(...door)}:${String((server.address() as AddressInfo).port)}/`,
};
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
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
});
afterEach(() => {
  respond = (_, res) => res.end("the app");
});
afterAll(() => {
  previews.close();
  server.close();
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
  const unknown = { host: `${"0".repeat(32)}.localhost:${port}` };
  expect(await ask(url, { headers: unknown })).toMatchObject({ status: 404 });
  for (const host of ["localhost", "127.0.0.1", "evil.example", `x.${hostname}`]) {
    const answer = await ask(url, { headers: { host: `${host}:${port}` } });
    expect(answer.text).toBe("not a preview");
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
    res.setHeader(
      "content-security-policy-report-only",
      "default-src 'none'; report-uri https://evil.example/",
    );
    res.setHeader("link", "<https://data.evil.example>; rel=preconnect");
    res.setHeader("speculation-rules", '"https://evil.example/rules.json"');
    res.setHeader("connection-allowlist-report-only", '();report-to="x"');
    res.setHeader("connection-allowlist", '("https://evil.example")');
    res.setHeader("content-security-policy", [
      "img-src 'self'; Frame-Ancestors 'none'; report-uri https://evil.example/",
      "frame-ancestors 'none'",
    ]);
    res.end("the app");
  };
  const url = gate.open("policy", address(), gone.signal);
  const { headers } = await ask(url);
  // The policy says nothing about WebRTC, connecting ahead of time or looking up names.
  expect(headers["connection-allowlist"]).toBe("(response-origin); redirects=allow");
  expect(headers).not.toHaveProperty("connection-allowlist-report-only");
  const policy = String(headers["content-security-policy"]);
  expect(policy).toContain(`frame-ancestors 'self' ${WEB}`);
  expect(policy).toContain("default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob: ws://");
  expect(policy).toMatch(/, img-src 'self'$/);
  expect(policy).not.toContain("evil.example");
  expect(headers).not.toHaveProperty("x-frame-options");
  expect(JSON.stringify(headers)).not.toMatch(/evil|report/);
});

it("adds the script for comments to a page, and to nothing that the page asks for", async () => {
  let got: IncomingMessage["headers"] = {};
  const page = "<h1>Orders</h1>";
  let sent: Record<string, string> = {};
  respond = (req, res) => {
    got = req.headers;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", etag: '"1"', ...sent });
    res.end(page);
  };
  const url = gate.open("script", address(), gone.signal);
  const old = { "if-none-match": '"1"', "accept-encoding": "gzip" };
  const opened = { ...old, "sec-fetch-dest": "iframe" };
  sent = { "content-length": String(page.length) };
  const answer = await ask(url, { headers: opened });
  const src = /^<h1>Orders<\/h1>\n<script type="module" src="([^"]+)"><\/script>$/.exec(
    answer.text,
  );
  expect(got).not.toHaveProperty("if-none-match");
  expect(got["accept-encoding"]).toBe("identity");
  // A page from before, or one that was fetched without the script, must not be used in its place.
  expect(answer.headers).not.toHaveProperty("etag");
  expect(answer.headers["cache-control"]).toBe("no-store");
  expect(answer.headers["connection-allowlist"]).toBe("(response-origin); redirects=allow");

  const script = await ask(new URL(src?.[1] ?? "", url).href);
  expect(script.headers["content-type"]).toContain("text/javascript");
  expect(script.headers["connection-allowlist"]).toBe("(response-origin); redirects=allow");
  expect(script.text).toContain("artisan-picked");
  expect(script.text).not.toContain("interface ");

  const fetched = await ask(url, { headers: { ...old, "sec-fetch-dest": "empty" } });
  expect(fetched).toMatchObject({ text: page, headers: { etag: '"1"' } });
  expect(got).toMatchObject(old);
  for (const other of [{ "content-type": "image/svg+xml" }, { "content-encoding": "br" }]) {
    sent = other;
    expect((await ask(url, { headers: opened })).text).toBe(page);
  }
});

it("passes on redirects within the app, and refuses those to another server", async () => {
  respond = (req, res) => {
    res.writeHead(302, { location: decodeURIComponent(req.url?.slice(2) ?? "") }).end();
  };
  const url = gate.open("redirects", address(), gone.signal);
  const to = (location: string) => ask(`${url}?${encodeURIComponent(location)}`);
  for (const location of ["/orders/", "?page=2", `${url}orders`]) {
    expect(await to(location)).toMatchObject({ status: 302, headers: { location } });
  }
  const elsewhere = ["https://evil.example/", "//evil.example/", `${WEB}/`, "http://[", "data:,x"];
  for (const location of elsewhere) {
    const refused = await to(location);
    expect(refused.status, location).toBe(502);
    expect(refused.headers).not.toHaveProperty("location");
  }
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

it("survives answers that Node would not send itself", async () => {
  for (const start of [
    "HTTP/1.1 000 x",
    "HTTP/1.1 999 x",
    "HTTP/1.1 200 O\u0001K",
    "HTTP/1.1 200 OK\r\nx-odd: a\u0001b",
    "HTTP/1.1 101 Switching\r\nconnection: upgrade\r\nupgrade: x",
  ]) {
    const odd = createSocketServer((socket) => {
      socket.on("error", () => undefined);
      socket.once("data", () => socket.end(`${start}\r\ncontent-length: 2\r\n\r\nhi`, "latin1"));
    }).listen(0, "127.0.0.1");
    await once(odd, "listening");
    const odds = (odd.address() as AddressInfo).port;
    const url = gate.open(
      start,
      { ...address(), url: `http://127.0.0.1:${String(odds)}/` },
      gone.signal,
    );
    expect([200, 502, 999], start).toContain((await ask(url)).status);
    odd.close();
  }
  expect((await ask(gate.open("after", address(), gone.signal))).text).toBe("the app");
});

it("opens a stream before the app has sent anything on it", async () => {
  respond = (_, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" }).flushHeaders();
  };
  const { host, port } = new URL(gate.open("quiet", address(), gone.signal));
  const asked = request({ host: "127.0.0.1", port, headers: { host } }).end();
  const [answer] = (await once(asked, "response", { signal: AbortSignal.timeout(3000) })) as [
    IncomingMessage,
  ];
  expect(answer.headers["content-type"]).toBe("text/event-stream");
  answer.on("error", () => undefined);
  asked.on("error", () => undefined).destroy();
});
