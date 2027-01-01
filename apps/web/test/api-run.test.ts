import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { recordings } from "@artisan/runner";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ApiRun } from "../src/run/api-run.ts";
import { newKey } from "../src/run/new-key.ts";
import type { RunCommand } from "../src/run/source.ts";

// What the real control plane does only now and then. The browser tests use the real one.

const { run: log } = recordings.succeeds;
const eventMessage = (seq: number) =>
  `id: ${String(seq)}\ndata: ${JSON.stringify(log[seq - 1])}\n\n`;
const textMessage = (afterSeq: number, part: number) => {
  const at = new Date().toISOString();
  const chunk = { attemptId: "attempt-1", afterSeq, part, at, text: `${String(part)}\n` };
  return `id: ${String(afterSeq)}-${String(part)}\nevent: text\ndata: ${JSON.stringify(chunk)}\n\n`;
};

let answers: ((res: ServerResponse, req: IncomingMessage) => void)[];
let asked: string[];
let page: EventTarget & { visibilityState: string };
let stop: (() => void) | undefined;
const server = createServer((req, res) => {
  asked.push(req.url ?? "");
  const answer = answers.shift();
  if (answer) answer(res, req);
  else res.writeHead(204).end();
});

beforeEach(async () => {
  answers = [];
  asked = [];
  page = Object.assign(new EventTarget(), { visibilityState: "visible" });
  vi.stubGlobal("document", page);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
});
afterEach(async () => {
  stop?.();
  stop = undefined;
  vi.unstubAllGlobals();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

const open = () => {
  const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return new ApiRun("run-1", { url, eventsUrl: url });
};
const follow = (run = open()) => {
  stop = run.subscribe(() => undefined);
  return run;
};
const show = (visibilityState: string) => {
  page.visibilityState = visibilityState;
  page.dispatchEvent(new Event("visibilitychange"));
};
const seqs = (run: ApiRun) => run.getFeed().events.map(({ seq }) => seq);
const until = (check: () => boolean) => vi.waitUntil(check, { timeout: 4000, interval: 10 });

it("asks for what follows the last thing it has, and drops half a message and a repeat", async () => {
  answers = [
    (res) => {
      res.write(`retry: 1000\n\n${eventMessage(1)}${textMessage(1, 1)}${textMessage(1, 2)}`);
      res.write(eventMessage(2).slice(0, 40), () => res.destroy());
    },
    (res) => {
      res.write(textMessage(1, 2) + eventMessage(2) + eventMessage(3));
    },
  ];
  const run = follow();
  await until(() => seqs(run).length === 3);
  expect(asked).toEqual(["/runs/run-1/events?after=0-0", "/runs/run-1/events?after=1-2"]);
  expect(seqs(run)).toEqual([1, 2, 3]);
  expect(run.getFeed().texts.map(({ part }) => part)).toEqual([1, 2]);
});

it("reads a message that arrives in pieces, even within a character", async () => {
  const bytes = Buffer.from(eventMessage(1).replace("orders table", "naïve 📦 table"));
  answers = [
    (res) => {
      const cut = bytes.indexOf(Buffer.from("📦")) + 2;
      res.write(bytes.subarray(0, cut), () => {
        setTimeout(() => res.write(bytes.subarray(cut)), 30);
      });
    },
  ];
  const run = follow();
  await until(() => seqs(run).length === 1);
  expect(JSON.stringify(run.getFeed().events)).toContain("naïve 📦 table");
});

it("says when it is not connected, and keeps trying", async () => {
  answers = [
    (res) => res.writeHead(500).end(),
    (res) => {
      res.write(eventMessage(1));
    },
  ];
  const run = follow();
  await until(() => !run.getFeed().isConnected);
  await until(() => run.getFeed().isConnected);
  expect(seqs(run)).toEqual([1]);
});

it("does not try again for a run that does not exist", async () => {
  answers = [(res) => res.writeHead(404).end()];
  const run = follow();
  await until(() => run.isMissing);
  await new Promise((resolve) => setTimeout(resolve, 1200));
  expect(asked).toHaveLength(1);
});

it("stops its clock when a run that it was showing is gone", async () => {
  answers = [
    (res) => {
      res.write(eventMessage(1), () => res.destroy());
    },
    (res) => res.writeHead(404).end(),
  ];
  const run = follow();
  await until(() => run.isMissing);
  await new Promise((resolve) => setTimeout(resolve, 200));
  const { now } = run.getFeed();
  await new Promise((resolve) => setTimeout(resolve, 1200));
  expect(run.getFeed().now).toBe(now);
});

it("lets go of its connection while nobody can see the page", async () => {
  let closed = 0;
  answers = [
    (res) => {
      res.on("close", () => (closed += 1));
      res.write(eventMessage(1));
    },
    (res) => {
      res.write(eventMessage(2));
    },
  ];
  const run = follow();
  await until(() => seqs(run).length === 1);
  show("hidden");
  await until(() => closed === 1);
  expect(asked).toHaveLength(1);
  show("visible");
  await until(() => seqs(run).length === 2);
  expect(asked[1]).toBe("/runs/run-1/events?after=1-0");
  expect(run.getFeed().isConnected).toBe(true);
});

it("does not connect for a page that opens hidden", async () => {
  page.visibilityState = "hidden";
  follow();
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(asked).toEqual([]);
});

const limits = { microUsd: 1, minutes: 1, sandboxes: 1 };
it.each<[RunCommand, string, unknown]>([
  [{ type: "approve", key: "k", briefVersion: 2, limits }, "approve", { briefVersion: 2, limits }],
  [{ type: "steer", messageId: "k", text: "Hi" }, "messages", { text: "Hi" }],
  [
    { type: "steer", messageId: "k", text: "Hi", element: { tag: "h1", page: "/" } },
    "messages",
    { text: "Hi", element: { tag: "h1", page: "/" } },
  ],
  [{ type: "pause", key: "k" }, "pause", {}],
  [{ type: "resume", key: "k" }, "resume", {}],
  [{ type: "stop", key: "k" }, "stop", {}],
  [{ type: "change_limits", key: "k", limits }, "limits", { limits }],
])("sends $type with its key", async (command, name, body) => {
  let got: unknown;
  answers = [
    (res, req) => {
      void (async () => {
        const text = (await req.toArray()).join("");
        got = { key: req.headers["idempotency-key"], body: JSON.parse(text) as unknown };
        res.writeHead(204).end();
      })();
    },
  ];
  await open().send(command);
  expect(asked).toEqual([`/runs/run-1/${name}`]);
  expect(got).toEqual({ key: "k", body });
});

it.each([
  [409, "not_allowed_now", "CommandRefusedError", "There’s nothing to pause right now."],
  [404, "unknown_run", "CommandRefusedError", "The control plane doesn’t have this run any more."],
  [
    409,
    "old_brief",
    "CommandRefusedError",
    "This brief is from an older version of Artisan. Start a new run.",
  ],
  // Trying again may work, which the screen says for any other error.
  [500, "internal_error", "Error", "Oh no"],
])("explains an answer of %i %s", async (status, code, name, message) => {
  answers = [
    (res) => res.writeHead(status).end(JSON.stringify({ error: { code, message: "Oh no" } })),
  ];
  await expect(open().send({ type: "pause", key: "k" })).rejects.toMatchObject({ name, message });
});

it("makes keys that the API accepts, even where randomUUID is missing", () => {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const keys = Array.from({ length: 50 }, newKey);
  for (const key of keys) expect(key).toMatch(uuid);
  expect(new Set(keys).size).toBe(50);
});
