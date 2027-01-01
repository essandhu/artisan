import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";

import { createPreviewGate, refuseUnread } from "../../control-plane/src/preview-gate.ts";

// What a real browser makes of the gate's answers, for a page that tries to get out.

const gate = createPreviewGate([]);
const servers: Server[] = [];
const gone = new AbortController();
let browser: Browser | undefined;
let page: string;
let elsewhere: string;
/** What reached a server that the page must not reach. */
const reached: string[] = [];

/** Starts a server and returns its address. */
async function start(server: Server): Promise<string> {
  servers.push(server.listen(0, "127.0.0.1"));
  await once(server, "listening");
  return `http://localhost:${String((server.address() as AddressInfo).port)}/`;
}

beforeAll(async () => {
  elsewhere = await start(
    createServer((req, res) => {
      reached.push(req.url ?? "");
      res.writeHead(200, { "access-control-allow-origin": "*" }).end();
    }),
  );
  const app = await start(
    createServer((req, res) => {
      if (req.url === "/away") res.writeHead(302, { location: elsewhere }).end();
      else if (req.url === "/within") res.writeHead(302, { location: "/there" }).end();
      else if (req.url === "/dropped") req.socket.destroy();
      else res.setHeader("content-type", "text/html").end(`<h1>${req.url ?? ""}</h1>`);
    }),
  );
  const server = createServer((req, res) => {
    gate.answer(req, res);
  }).on("clientError", refuseUnread);
  const { port } = new URL(await start(server));
  const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
  page = `http://${gate.open("app", { url: app, expiresAt }, gone.signal)}:${port}/`;
  browser = await chromium.launch();
}, 60_000);

afterAll(async () => {
  await browser?.close();
  gate.close();
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
});

it("keeps a page in, also through the answers that the app did not give", async () => {
  const tab = await browser?.newPage();
  if (!tab) throw new Error("The browser did not start");
  await tab.goto(page);
  const answers = {
    app: "/other",
    "redirect away": "/away",
    "dropped connection": "/dropped",
    "address that is too long": `/${"a".repeat(20_000)}`,
  };
  for (const [name, path] of Object.entries(answers)) {
    const url = `${elsewhere}${encodeURIComponent(name)}`;
    // A frame has the rules of its own answer, and a page can act in any frame of its own origin.
    const tried = await tab.evaluate(
      async ({ path, url }) => {
        const frame = document.createElement("iframe");
        frame.src = path;
        const loaded = new Promise((resolve) => (frame.onload = resolve));
        document.body.append(frame);
        await loaded;
        const inside = frame.contentWindow as (Window & typeof globalThis) | null;
        const body = inside?.document.body;
        if (!inside || !body) return "no way in";
        const image = inside.document.createElement("img");
        image.src = url;
        const form = inside.document.createElement("form");
        form.action = url;
        body.append(image, form);
        const answer = await inside.fetch(url).then(
          () => "got out",
          () => "kept in",
        );
        form.submit();
        await new Promise((resolve) => setTimeout(resolve, 200));
        return answer;
      },
      { path, url },
    );
    expect(tried, name).toBe("kept in");
  }
  expect(reached).toEqual([]);
});

it("lets a page redirect within its app", async () => {
  const tab = await browser?.newPage();
  await tab?.goto(page);
  await tab?.evaluate(() => {
    location.href = "/within";
  });
  await tab?.getByRole("heading", { name: "/there" }).waitFor({ timeout: 5000 });
  expect(tab?.url()).toBe(`${page}there`);
});
