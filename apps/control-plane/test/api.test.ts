import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { request } from "node:http";
import { connect } from "node:net";
import { networkInterfaces } from "node:os";

import type { AgentTextChunk, RunEvent } from "@artisan/core";
import {
  DEFAULT_LIMITS,
  startApi,
  startControlPlane,
  type Api,
  type ControlPlane,
} from "@artisan/control-plane";
import { readRunFeed } from "@artisan/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { useDatabase } from "../../../packages/db/test/test-database.ts";
import { useRuns } from "./runs.ts";
import { SETUP, TIMING } from "./setup.ts";
import { agent, endless, finished, usage, World } from "./world.ts";

// Many steps, each with several transactions, can be slow on a busy machine.
vi.setConfig({ testTimeout: 20_000 });

const WEB = "http://localhost:3000";
const database = useDatabase();
const world = new World();
let plane: ControlPlane;
let api: Api;
beforeAll(async () => {
  plane = await startControlPlane({
    ...SETUP,
    databaseUrl: database.url,
    runner: world,
    sandboxes: world.sandboxes,
    code: world.code,
    integrator: world.integrator,
    briefWriter: world.briefWriter,
    issues: world.issues,
    timing: TIMING,
  });
  api = await startApi({ plane, userId: "erick", port: 0, origins: [WEB], pollMs: 10 });
});
afterAll(async () => {
  await api.close();
  await plane.shutdown();
});
const runs = useRuns(database.pool, () => plane);

const send = (path: string, body: unknown = {}, key: string = randomUUID()) =>
  fetch(`${api.url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify(body),
  });
const refusal = async (response: Response) => {
  const { error } = (await response.json()) as { error: { code: string; message: string } };
  return { status: response.status, code: error.code };
};

interface FollowOptions {
  after?: number | string;
  lastId?: number | string;
  signal?: AbortSignal;
}

/** Reads a run's stream as a browser does: only whole messages count. */
async function* followAll(
  runId: string,
  { after, lastId, signal }: FollowOptions = {},
  url = api.eventsUrl,
): AsyncGenerator<{ id: string } & ({ event: RunEvent } | { text: AgentTextChunk })> {
  const query = after === undefined ? "" : `?after=${String(after)}`;
  const response = await fetch(`${url}/runs/${runId}/events${query}`, {
    headers: { ...(lastId !== undefined && { "last-event-id": String(lastId) }) },
    ...(signal && { signal }),
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/event-stream");
  let buffered = "";
  for await (const text of (response.body ?? new ReadableStream()).pipeThrough(
    new TextDecoderStream(),
  )) {
    const messages = (buffered + text).split("\n\n");
    buffered = messages.pop() ?? "";
    for (const message of messages) {
      const fields = new Map(
        message.split("\n").map((line) => {
          const at = line.indexOf(": ");
          return [line.slice(0, at), line.slice(at + 2)];
        }),
      );
      const data = fields.get("data");
      if (data === undefined) continue;
      const id = fields.get("id") ?? "";
      if (fields.get("event") === "text") {
        const text = JSON.parse(data) as AgentTextChunk;
        expect(id).toBe(`${String(text.afterSeq)}-${String(text.part)}`);
        yield { id, text };
        continue;
      }
      const event = JSON.parse(data) as RunEvent;
      expect(id).toBe(String(event.seq));
      yield { id, event };
    }
  }
}

async function* follow(
  runId: string,
  options: FollowOptions = {},
  url = api.eventsUrl,
): AsyncGenerator<RunEvent> {
  for await (const item of followAll(runId, options, url)) if ("event" in item) yield item.event;
}

describe("commands", () => {
  it("take a run from its creation to a stop, once each however often they are sent", async () => {
    const runId = randomUUID();
    world.script(runId, { attempts: [endless(), endless()], speed: "normal" });
    const twice = async (path: string, body?: unknown, key: string = randomUUID()) => {
      const first = await send(path, body, key);
      const second = await send(path, body, key);
      expect(second.status).toBe(first.status);
      return first;
    };

    const inputs = [{ kind: "text", text: "Add CSV export" }];
    const created = await twice("/runs", { repoId: "repo-1", inputs }, runId);
    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({ runId });
    const [first] = await runs.events(runId);
    expect(first).toMatchObject({
      actor: { kind: "user", id: "erick" },
      payload: { repoId: "repo-1", inputs, limits: DEFAULT_LIMITS },
    });

    await runs.untilStatus(runId, "awaiting_approval");
    const approval = { briefVersion: 1, limits: DEFAULT_LIMITS };
    expect((await twice(`/runs/${runId}/approve`, approval)).status).toBe(204);
    await runs.untilEvent(runId, "spend.recorded");
    const messageId = randomUUID();
    await twice(`/runs/${runId}/messages`, { text: "Keep the old order" }, messageId);
    await runs.untilEvent(runId, "steer.delivered");
    // The same key for another command is another command.
    const key = randomUUID();
    await twice(`/runs/${runId}/pause`, {}, key);
    await runs.untilStatus(runId, "paused");
    const limits = { ...DEFAULT_LIMITS, minutes: 90 };
    await twice(`/runs/${runId}/limits`, { limits }, key);
    await twice(`/runs/${runId}/resume`, {}, key);
    await runs.untilEvent(runId, "attempt.started", 2);
    await twice(`/runs/${runId}/stop`, {}, key);
    await runs.untilStatus(runId, "stopped");

    const people = (await runs.events(runId)).filter(({ actor }) => actor.kind === "user");
    expect(people.map(({ type }) => type)).toEqual([
      "run.created",
      "run.approved",
      "steer.sent",
      "run.pause_requested",
      "run.paused",
      "run.limits_changed",
      "run.resumed",
      "run.stop_requested",
      "run.stopped",
    ]);
    expect(people[2]?.payload).toEqual({ messageId, text: "Keep the old order" });
  });

  it("take a message about an element, and no details that it should not have", async () => {
    const runId = randomUUID();
    world.script(runId, { attempts: [endless()], speed: "normal" });
    await runs.begin(runId);
    await runs.untilEvent(runId, "spend.recorded");
    const element = { tag: "button", page: "/", text: "Save", file: "src/save.tsx", line: 4 };
    const comment = (change: object) =>
      send(`/runs/${runId}/messages`, { text: "Greener", element: { ...element, ...change } });
    expect((await comment({ file: "../../etc/passwd" })).status).toBe(400);
    expect((await comment({ note: "x" })).status).toBe(400);
    expect((await comment({})).status).toBe(204);
    expect(await runs.find(runId, "steer.sent")).toMatchObject([
      { version: 2, payload: { text: "Greener", element } },
    ]);
    await runs.stop(runId);
  });

  it("act on both runs when two are sent the same key", async () => {
    const [a, b, key] = [randomUUID(), randomUUID(), randomUUID()];
    for (const runId of [a, b]) {
      await runs.draft(runId);
      expect((await send(`/runs/${runId}/stop`, {}, key)).status).toBe(204);
      expect(await runs.status(runId)).toBe("stopped");
    }
  });

  it("change the monthly limit", async () => {
    expect((await send("/month-limit", { microUsd: 30_000_000 })).status).toBe(204);
    const { rows } = await database.pool.query(
      "select micro_usd::int as limit, set_by from month_limit order by id desc limit 1",
    );
    expect(rows).toEqual([{ limit: 30_000_000, set_by: "erick" }]);
  });

  it("say why they are refused", async () => {
    const runId = randomUUID();
    await runs.draft(runId);
    const approval = { briefVersion: 1, limits: DEFAULT_LIMITS };
    const inputs = [{ kind: "text", text: "Add CSV export" }];
    const cases: [Promise<Response>, number, string][] = [
      [send(`/runs/${runId}/pause`), 409, "not_allowed_now"],
      [send(`/runs/${runId}/approve`, { ...approval, briefVersion: 2 }), 409, "stale_brief"],
      [send(`/runs/${runId}/approve`, { ...approval, userId: "eve" }), 400, "invalid_request"],
      [send(`/runs/${runId}/messages`, { text: "" }), 400, "invalid_request"],
      [send(`/runs/${runId}/stop`, {}, "not-a-uuid"), 400, "invalid_request"],
      [send(`/runs/not-a-uuid/stop`), 400, "invalid_request"],
      [send("/runs", { repoId: "nowhere", inputs }), 404, "unknown_repo"],
      [send(`/runs/${runId}/delete`), 404, "unknown_address"],
      [send(`/runs/${runId}/toString`), 404, "unknown_address"],
      [fetch(`${api.url}/runs/${runId}/stop`), 405, "wrong_method"],
      [send(`/runs/${runId}/events`), 405, "wrong_method"],
      ...["approve", "messages", "pause", "resume", "stop", "limits"].map(
        (name): [Promise<Response>, number, string] => {
          const bodies: Record<string, unknown> = {
            approve: approval,
            messages: { text: "Hello" },
            limits: { limits: DEFAULT_LIMITS },
          };
          return [send(`/runs/${randomUUID()}/${name}`, bodies[name]), 404, "unknown_run"];
        },
      ),
    ];
    for (const [response, status, code] of cases) {
      expect(await refusal(await response)).toEqual({ status, code });
    }
    expect(await runs.types(runId)).toEqual(["run.created", "run.brief_ready"]);
  });

  it("refuse a body that is not JSON or is far too large", async () => {
    const post = (body: string) =>
      fetch(`${api.url}/runs`, {
        method: "POST",
        headers: { "idempotency-key": randomUUID() },
        body,
      });
    expect(await refusal(await post("{"))).toEqual({ status: 400, code: "invalid_request" });
    expect(await refusal(await post(" ".repeat(5_000_001)))).toEqual({
      status: 413,
      code: "too_large",
    });
  });
});

it("lets no page act from the answer to an address that is too long", async () => {
  // A preview is at the same port, and nobody can tell which of the two it was for.
  const answer = await fetch(`${api.url}/${"a".repeat(20_000)}`);
  expect(answer.status).toBe(431);
  expect(answer.headers.get("content-security-policy")).toContain("default-src 'none'");
  expect(answer.headers.get("connection-allowlist")).toContain("(response-origin)");
});

describe("closing", () => {
  const closes = async (plane: ControlPlane, sent: string) => {
    const other = await startApi({ plane, userId: "erick", port: 0, closeGraceMs: 200 });
    const socket = connect(Number(new URL(other.url).port), "127.0.0.1");
    socket.on("error", () => undefined);
    // Nothing reads from this socket, as if its client had frozen.
    socket.pause();
    socket.write(sent);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const begunAt = performance.now();
    await other.close();
    socket.destroy();
    return performance.now() - begunAt;
  };

  it("does not wait for ever for a request that never ends", async () => {
    const head = `POST /runs HTTP/1.1\r\nhost: localhost\r\nidempotency-key: ${randomUUID()}\r\n`;
    expect(await closes(plane, `${head}content-length: 100\r\n\r\n{`)).toBeLessThan(2000);
  });

  it("does not wait for ever for a client that stopped reading", async () => {
    const event = {
      runId: randomUUID(),
      seq: 1,
      at: new Date().toISOString(),
      type: "steer.sent",
      version: 1,
      actor: { kind: "user", id: "erick" },
      payload: { messageId: "m", text: "x".repeat(20_000_000) },
    } satisfies RunEvent;
    const endless: ControlPlane = {
      ...plane,
      readFeed: () => Promise.resolve({ items: [{ event }], isOver: false }),
    };
    const path = `/runs/${event.runId}/events`;
    expect(await closes(endless, `GET ${path} HTTP/1.1\r\nhost: localhost\r\n\r\n`)).toBeLessThan(
      2000,
    );
  });

  it("does not wait at all for open pages and unused connections", async () => {
    const runId = randomUUID();
    await runs.draft(runId);
    const other = await startApi({ plane, userId: "erick", port: 0, pollMs: 10 });
    const unused = connect(Number(new URL(other.url).port), "127.0.0.1");
    unused.on("error", () => undefined);
    const page = await fetch(`${other.eventsUrl}/runs/${runId}/events`);
    const begunAt = performance.now();
    await other.close();
    expect(performance.now() - begunAt).toBeLessThan(1000);
    await page.text();
  });

  it("lets a command under way finish first", async () => {
    let finish: (() => void) | undefined;
    const slow: ControlPlane = {
      ...plane,
      changeMonthLimit: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    };
    const other = await startApi({ plane: slow, userId: "erick", port: 0 });
    const answer = fetch(`${other.url}/month-limit`, {
      method: "POST",
      headers: { "idempotency-key": randomUUID() },
      body: JSON.stringify({ microUsd: 1 }),
    });
    await vi.waitUntil(() => finish);
    const closed = other.close();
    const finishedAt = performance.now();
    finish?.();
    expect((await answer).status).toBe(204);
    await closed;
    expect(performance.now() - finishedAt).toBeLessThan(1000);
  });
});

// There is no sign-in, so this is what keeps everyone else on the network out.
it("can be reached only from this machine", async () => {
  const reaches = async (host: string) => {
    const socket = connect({ host, port: Number(new URL(api.url).port), timeout: 2000 });
    socket.on("timeout", () => socket.destroy(new Error("No answer")));
    try {
      await once(socket, "connect");
      return true;
    } catch {
      return false;
    } finally {
      socket.destroy();
    }
  };
  const others = Object.values(networkInterfaces())
    .flatMap((found) => found ?? [])
    .filter(({ internal, scopeid }) => !internal && !scopeid)
    .map(({ address }) => address);
  expect(await reaches("127.0.0.1")).toBe(true);
  // The last one stands in for the network where this machine has none.
  for (const host of [...others, "127.0.0.2"]) expect(await reaches(host), host).toBe(false);
});

describe("other websites", () => {
  const ask = (headers: Record<string, string>, method = "POST") =>
    new Promise<{ status: number | undefined; allowed: string | undefined }>((resolve, reject) => {
      const path = `${api.url}/runs/${randomUUID()}/stop`;
      request(path, { method, headers: { "idempotency-key": randomUUID(), ...headers } }, (res) => {
        res.resume();
        resolve({
          status: res.statusCode,
          allowed: res.headers["access-control-allow-origin"],
        });
      })
        .on("error", reject)
        .end();
    });

  it("cannot call, but the web app can", async () => {
    // The run does not exist, so 404 means that the request was let in.
    expect(await ask({ origin: WEB })).toEqual({ status: 404, allowed: WEB });
    expect(await ask({ origin: WEB }, "OPTIONS")).toEqual({ status: 204, allowed: WEB });
    for (const origin of ["https://evil.example", "http://localhost:3001", "null"]) {
      expect(await ask({ origin })).toEqual({ status: 403, allowed: undefined });
      expect(await ask({ origin }, "OPTIONS")).toEqual({ status: 403, allowed: undefined });
    }
  });

  it("cannot call by pointing a name of their own at this machine", async () => {
    expect(await ask({ host: "evil.example" })).toMatchObject({ status: 403 });
    expect(await ask({ host: "localhost.evil.example:80" })).toMatchObject({ status: 403 });
    expect(await ask({ host: "localhost:4000" })).toMatchObject({ status: 404 });
  });
});

describe("the event stream", () => {
  it("gives a client that keeps disconnecting everything exactly once, in order", async () => {
    const runId = randomUUID();
    const steps = Array.from({ length: 40 }, (_, i) => [
      [
        i * 20,
        { type: "action_started", actionId: `a${String(i)}`, kind: "edit", summary: "Edit" },
      ],
      // Two pieces that make one line, and two lines in one piece.
      [i * 20 + 5, { type: "text", text: `Step ${String(i)} ` }],
      [i * 20 + 10, usage(1000 + i)],
      [i * 20 + 15, { type: "text", text: "is\ndone.\n" }],
    ]).flat() as Parameters<typeof agent>;
    world.script(runId, { attempts: [agent(...steps, [820, finished()])], speed: "normal" });
    await runs.draft(runId);

    const all: Awaited<ReturnType<typeof readRunFeed>> = [];
    const seen: RunEvent[] = [];
    let lastId: string | undefined;
    let connections = 0;
    const isDone = () => {
      const last = seen.at(-1);
      return last?.type === "check.finished" && last.payload.result === "passed";
    };
    const following = (async () => {
      while (!isDone()) {
        connections++;
        const cut = new AbortController();
        // Cut at some moment rather than after some event, so that it can fall within a message.
        const timer = setTimeout(
          () => {
            cut.abort();
          },
          5 + Math.random() * 60,
        );
        try {
          const options = { after: 0, signal: cut.signal };
          for await (const { id, ...item } of followAll(runId, {
            ...options,
            ...(lastId !== undefined && { lastId }),
          })) {
            lastId = id;
            all.push(item);
            if ("event" in item) seen.push(item.event);
            if (isDone()) break;
          }
        } catch (error) {
          if (!cut.signal.aborted) throw error;
        } finally {
          clearTimeout(timer);
          cut.abort();
        }
      }
    })();
    await runs.approve(runId);
    await following;

    expect(connections).toBeGreaterThan(5);
    const log = await runs.events(runId);
    expect(log.length).toBeGreaterThan(80);
    expect(seen).toEqual(log.slice(0, seen.length));
    expect(log.slice(seen.length).map(({ type }) => type)).toEqual(
      log.length > seen.length ? ["sandbox.ended"] : [],
    );
    const stored = await readRunFeed(database.pool, runId, { seq: 0, part: 0 });
    expect(all).toEqual(stored.slice(0, all.length));
    const words = all.flatMap((item) => ("text" in item ? [item.text.text] : []));
    expect(words.join("")).toBe(
      Array.from({ length: 40 }, (_, i) => `Step ${String(i)} is\ndone.\n`).join(""),
    );
  });

  it("starts after the event named in the address, unless the client has seen more", async () => {
    const runId = randomUUID();
    await runs.draft(runId);
    const firstSeq = async (options: Parameters<typeof follow>[1]) => {
      for await (const event of follow(runId, options)) return event.seq;
      return undefined;
    };
    expect(await firstSeq({})).toBe(1);
    expect(await firstSeq({ after: 1 })).toBe(2);
    expect(await firstSeq({ after: 0, lastId: 1 })).toBe(2);
  });

  it("refuses an unknown run and a position that is not one", async () => {
    const get = async (path: string) => refusal(await fetch(`${api.url}/runs/${path}`));
    const unknown = { status: 404, code: "unknown_run" };
    expect(await get(`${randomUUID()}/events`)).toEqual(unknown);
    for (const after of ["-1", "x", "1.5", "9999999999", "1-", "1-x", "1-9999999999", "1-2-3"]) {
      expect(await get(`${randomUUID()}/events?after=${after}`)).toEqual({
        status: 400,
        code: "invalid_request",
      });
    }
  });

  it("ends when the server closes, so that the client connects to the next one", async () => {
    const runId = randomUUID();
    await runs.draft(runId);
    const other = await startApi({ plane, userId: "erick", port: 0, pollMs: 10 });
    const response = await fetch(`${other.url}/runs/${runId}/events`);
    await other.close();
    expect(await response.text()).toContain("id: 2\n");
  });

  it("has an address of its own, because browsers limit the connections to each", async () => {
    expect(new URL(api.eventsUrl).host).not.toBe(new URL(api.url).host);
    const runId = randomUUID();
    await runs.draft(runId);
    const cut = new AbortController();
    const open = await Promise.all(
      Array.from({ length: 8 }, () =>
        fetch(`${api.eventsUrl}/runs/${runId}/events`, { signal: cut.signal }),
      ),
    );
    expect(open.map(({ status }) => status)).toEqual(Array(8).fill(200));
    expect((await send(`/runs/${runId}/stop`)).status).toBe(204);
    cut.abort();
  });

  it("ends for good once the run is over, so that it does not hold a connection", async () => {
    const runId = randomUUID();
    world.script(runId, { attempts: [endless()], speed: "normal" });
    await runs.begin(runId);
    await runs.untilEvent(runId, "spend.recorded");
    const url = `${api.url}/runs/${runId}/events`;
    const response = await fetch(url);
    await runs.stop(runId);
    const text = await response.text();
    const log = await runs.events(runId);
    expect(log.at(-1)?.type).toBe("run.stopped");
    expect(text.match(/^id: \d+$/gm)).toEqual(log.map(({ seq }) => `id: ${String(seq)}`));
    // This answer tells a browser not to connect again.
    expect((await fetch(`${url}?after=${String(log.length)}`)).status).toBe(204);
    // Someone who opens it later still gets all of it.
    expect(await (await fetch(url)).text()).toBe(text);
  });

  it("stays open while the database cannot be read, and then goes on", async () => {
    const runId = randomUUID();
    await runs.draft(runId);
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let reads = 0;
    // Down for the first reads, and again after the first event was sent.
    const flaky: ControlPlane = {
      ...plane,
      async readFeed(id, after) {
        reads++;
        if (reads < 3 || reads === 4) throw new Error("The database is down");
        const { items, isOver } = await plane.readFeed(id, after);
        return { items: items.slice(0, 1), isOver };
      },
    };
    const other = await startApi({ plane: flaky, userId: "erick", port: 0, pollMs: 10 });
    try {
      const seen: number[] = [];
      for await (const { seq } of follow(runId, {}, other.eventsUrl)) {
        seen.push(seq);
        if (seen.length === 2) break;
      }
      expect(seen).toEqual([1, 2]);
      // Once for each time it went down, however often it was tried.
      expect(logged).toHaveBeenCalledTimes(2);
    } finally {
      logged.mockRestore();
      await other.close();
    }
  });
});
