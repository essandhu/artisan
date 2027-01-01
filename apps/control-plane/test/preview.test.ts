import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import type { PreviewState } from "@artisan/core";
import { startApi, startControlPlane, type Api, type ControlPlane } from "@artisan/control-plane";
import type { FakeProcess } from "@artisan/sandbox";
import { afterAll, beforeAll, beforeEach, expect, it, vi, type MockInstance } from "vitest";

import { useDatabase } from "../../../packages/db/test/test-database.ts";
import { Previews } from "../src/previews.ts";
import { useRuns } from "./runs.ts";
import { SETUP, TIMING } from "./setup.ts";
import { endless, World } from "./world.ts";

vi.setConfig({ testTimeout: 20_000 });

const WEB = "http://localhost:3000";
const database = useDatabase();
const world = new World();
let plane: ControlPlane;
let api: Api;
/** Stands in for the app, because nothing real runs in a fake sandbox. */
let app: Server;
let preview: MockInstance<World["sandboxes"]["preview"]>;
/** How often each run's app was started. */
let starts: string[] = [];

beforeAll(async () => {
  app = createServer((_, res) => res.end("the app"));
  app.listen(0, "127.0.0.1");
  await once(app, "listening");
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
  app.closeAllConnections();
  app.close();
});
const runs = useRuns(database.pool, () => plane);

const address = (port: number) =>
  Promise.resolve({
    url: `http://127.0.0.1:${String(port)}/`,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
beforeEach(() => {
  starts = [];
  vi.restoreAllMocks();
  preview = vi
    .spyOn(world.sandboxes, "preview")
    .mockImplementation(() => address((app.address() as AddressInfo).port));
});

const forever = (process: FakeProcess) =>
  new Promise<number>((resolve) => {
    process.signal.addEventListener("abort", () => {
      resolve(0);
    });
  });
/** Drafts a run whose repo says how to start its app. */
const draft = async (run: (process: FakeProcess) => number | Promise<number> = forever) => {
  const runId = randomUUID();
  world.script(runId, {
    attempts: [endless(), endless()],
    speed: "normal",
    check: (process) => {
      if (process.args[0] !== "dev") return 0;
      starts.push(runId);
      return run(process);
    },
  });
  await runs.draft(runId);
  await database.pool.query(
    "update repo set preview_command = $2, preview_port = 3000 where id = $1",
    [runId, `pnpm dev ${runId}`],
  );
  return runId;
};
const post = (runId: string, headers = {}) =>
  fetch(`${api.url}/runs/${runId}/preview`, { method: "POST", headers });
const ask = async (runId: string) => (await (await post(runId)).json()) as PreviewState;
const untilReady = async (runId: string) => {
  let url = "";
  await runs.until("the preview is ready", async () => {
    const found = await ask(runId);
    if (found.state === "ready") ({ url } = found);
    return found.state === "ready";
  });
  return url;
};

it("runs the app while an agent works, once for everyone who looks", async () => {
  const runId = await draft();
  expect(await ask(runId)).toEqual({ state: "off" });
  await runs.approve(runId);
  await runs.untilEvent(runId, "agent.action_started");
  expect(starts).toEqual([]);

  const url = await untilReady(runId);
  expect(url).toMatch(/^http:\/\/[0-9a-f]{32}\.localhost:\d+\/$/);
  const again = await Promise.all([ask(runId), ask(runId), ask(runId)]);
  expect(again).toEqual(again.map(() => ({ state: "ready", url })));
  expect(starts).toEqual([runId]);
  expect(preview).toHaveBeenCalledTimes(1);
  expect(preview).toHaveBeenCalledWith(world.sandboxOf(runId), 3000);

  await runs.pause(runId);
  await runs.untilStatus(runId, "paused");
  expect(await ask(runId)).toEqual({ state: "off" });
  // The next agent has a sandbox of its own, and so has its app.
  await runs.resume(runId);
  expect(await untilReady(runId)).not.toBe(url);
  expect(starts).toEqual([runId, runId]);
  await runs.stop(runId);
});

it("starts the app only once the code is there", async () => {
  let load: () => void = () => undefined;
  const loading = new Promise<void>((resolve) => (load = resolve));
  let isLoaded = false;
  const runId = await draft((process) => {
    expect(isLoaded).toBe(true);
    return forever(process);
  });
  vi.spyOn(world.code, "load").mockImplementation(() => loading);
  await runs.approve(runId);
  await runs.untilEvent(runId, "sandbox.created");
  for (let i = 0; i < 3; i++) expect(await ask(runId)).toEqual({ state: "starting" });
  expect(starts).toEqual([]);
  isLoaded = true;
  load();
  await untilReady(runId);
  await runs.stop(runId);
});

it("starts an app that ended again, and says so meanwhile", async () => {
  let isBroken = true;
  const runId = await draft((process) => (isBroken ? 1 : forever(process)));
  await runs.approve(runId);
  await runs.until("it has failed", async () => (await ask(runId)).state === "failed");
  await runs.until("it was tried again", () => Promise.resolve(starts.length > 2));
  isBroken = false;
  await untilReady(runId);
  expect((await ask(runId)).state).toBe("ready");
  await runs.stop(runId);
});

it("starts the app at once after a restart, however often it had failed before", async () => {
  let isBroken = true;
  const runId = await draft((process) => (isBroken ? 1 : forever(process)));
  await runs.approve(runId);
  await runs.until("it has failed often", async () => {
    await ask(runId);
    return starts.length >= 6;
  });
  // Stands in for a new server, with the waits that a real one has.
  const code = { loadCode: () => Promise.resolve() };
  const timing = { retryMs: 1000, callMs: 2000 };
  const later = new Previews(world.sandboxes, code, database.pool, timing);
  isBroken = false;
  await runs.until(
    "it runs",
    async () => (await later.open(runId)).state === "ready",
    // Less than the waits for two of those failures.
    2500,
  );
  expect((await later.open(runId)).state).toBe("ready");
  later.close();
  await runs.stop(runId);
});

/** Saves another command and port, and notes each app's start and end, by its last argument. */
const change = async (runId: string, name: string, port: number) => {
  await database.pool.query(
    "update repo set preview_command = $2, preview_port = $3 where id = $1",
    [runId, `pnpm dev ${runId} ${name}`, port],
  );
};
const noted = (notes: string[]) => async (process: FakeProcess) => {
  const name = process.args[2] ?? "first";
  notes.push(`${name} starts`);
  if (name === "broken") return 1;
  await forever(process);
  notes.push(`${name} ends`);
  return 0;
};

it("starts the app anew when its command or port changes, after the old one has ended", async () => {
  const notes: string[] = [];
  const runId = await draft(noted(notes));
  await runs.approve(runId);
  const url = await untilReady(runId);
  await change(runId, "second", 4000);
  // Another address, so that a page that shows the old app loads the new one.
  expect(await untilReady(runId)).not.toBe(url);
  expect(notes).toEqual(["first starts", "first ends", "second starts"]);
  expect(preview).toHaveBeenLastCalledWith(world.sandboxOf(runId), 4000);

  await change(runId, "broken", 4000);
  await runs.until("it has failed", async () => (await ask(runId)).state === "failed");
  await change(runId, "fixed", 4000);
  await untilReady(runId);
  expect(notes.slice(3, 5)).toEqual(["second ends", "broken starts"]);
  expect(notes.at(-1)).toBe("fixed starts");
  await runs.stop(runId);
});

it("ends the app that an earlier server started with other settings", async () => {
  const notes: string[] = [];
  const runId = await draft(noted(notes));
  await runs.approve(runId);
  await runs.untilEvent(runId, "sandbox.created");
  const code = { loadCode: () => Promise.resolve() };
  const serve = () => new Previews(world.sandboxes, code, database.pool, TIMING);
  const [earlier, later] = [serve(), serve()];
  await runs.until("it runs", async () => (await earlier.open(runId)).state === "ready");
  earlier.close();
  await change(runId, "second", 3000);
  await runs.until("it runs", async () => (await later.open(runId)).state === "ready");
  expect(notes).toEqual(["first starts", "first ends", "second starts"]);
  later.close();
  await runs.stop(runId);
});

it("never shows the app of other settings after a restart", async () => {
  const notes: string[] = [];
  const runId = await draft(noted(notes));
  await runs.approve(runId);
  await runs.untilEvent(runId, "sandbox.created");
  const code = { loadCode: () => Promise.resolve() };
  const serve = () => new Previews(world.sandboxes, code, database.pool, TIMING);
  const [earlier, later] = [serve(), serve()];
  const untilShown = (previews: Previews) =>
    runs.until("it runs", async () => (await previews.open(runId)).state === "ready");
  await change(runId, "a", 3000);
  await untilShown(earlier);
  await change(runId, "b", 3000);
  await untilShown(earlier);
  earlier.close();
  await change(runId, "a", 3000);
  // As slow as a real one, so that there is time to ask in between.
  const exec = world.sandboxes.exec.bind(world.sandboxes);
  vi.spyOn(world.sandboxes, "exec").mockImplementation(async (...call) => {
    await new Promise((resolve) => setTimeout(resolve, 200));
    return exec(...call);
  });
  await untilShown(later);
  expect(notes).toEqual(["a starts", "a ends", "b starts", "b ends", "a starts"]);
  later.close();
  await runs.stop(runId);
});

it("starts nothing for new settings while the old app is still being started", async () => {
  const notes: string[] = [];
  const runId = await draft(noted(notes));
  await runs.approve(runId);
  await runs.untilEvent(runId, "agent.action_started");
  const exec = world.sandboxes.exec.bind(world.sandboxes);
  const held = Promise.withResolvers<undefined>();
  const execs = vi.spyOn(world.sandboxes, "exec").mockImplementation(async (...call) => {
    await held.promise;
    return exec(...call);
  });
  await ask(runId);
  await runs.until("it is being started", () => Promise.resolve(execs.mock.calls.length === 1));
  await change(runId, "second", 3000);
  await ask(runId);
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(execs).toHaveBeenCalledTimes(1);
  held.resolve(undefined);
  await untilReady(runId);
  expect(notes).toEqual(["first starts", "first ends", "second starts"]);
  await runs.stop(runId);
});

it("ends the app when its command is removed, and starts it when that comes back", async () => {
  const notes: string[] = [];
  const runId = await draft(noted(notes));
  await runs.approve(runId);
  await untilReady(runId);
  await database.pool.query(
    "update repo set preview_command = null, preview_port = null where id = $1",
    [runId],
  );
  expect(await ask(runId)).toEqual({ state: "none" });
  await runs.until("it has ended", () => Promise.resolve(notes.includes("first ends")));
  await change(runId, "first", 3000);
  await untilReady(runId);
  expect(notes).toEqual(["first starts", "first ends", "first starts"]);
  await runs.stop(runId);
});

it("replaces an app that an earlier version of the harness started", async () => {
  const notes: string[] = [];
  const runId = await draft(noted(notes));
  await runs.approve(runId);
  await runs.untilEvent(runId, "agent.action_started");
  await world.sandboxes.exec(world.sandboxOf(runId), {
    idempotencyKey: `${runId}/attempt-1/preview/1`,
    argv: ["sh", "-c", `printenv MARK; pnpm dev ${runId} old`],
    env: { MARK: randomUUID() },
    maxSeconds: 60,
  });
  await untilReady(runId);
  expect(notes).toEqual(["old starts", "old ends", "first starts"]);
  await runs.stop(runId);
});

it.each([
  ["nothing", ""],
  ["a warning before its mark", "sh: warning: setlocale: cannot change locale\n"],
  ["much, and no mark", "x".repeat(2000)],
])("shows an app in a sandbox that prints %s", async (_, words) => {
  const notes: string[] = [];
  const runId = await draft(noted(notes));
  const output = world.sandboxes.output.bind(world.sandboxes);
  vi.spyOn(world.sandboxes, "output").mockImplementation(async function* (command, afterByte) {
    for await (const chunk of output(command, afterByte)) {
      if (chunk.kind === "exit") yield chunk;
      else if (words !== "") {
        const isMarked = words.endsWith("\n");
        const text = words + (isMarked ? Buffer.from(chunk.data).toString() : "");
        yield { ...chunk, data: new TextEncoder().encode(text) };
      }
    }
  });
  await runs.approve(runId);
  await untilReady(runId);
  expect(notes).toEqual(["first starts"]);
  await runs.stop(runId);
});

it("waits for an app that does not answer yet", async () => {
  const runId = await draft();
  preview.mockImplementation(() => address(1));
  await runs.approve(runId);
  await runs.until("it has started", async () => {
    await ask(runId);
    return starts.length === 1;
  });
  expect(await ask(runId)).toEqual({ state: "starting" });
  await runs.stop(runId);
});

it("gets a new address before the provider's ends, and keeps its own", async () => {
  const { port } = app.address() as AddressInfo;
  preview.mockResolvedValue({
    url: `http://127.0.0.1:${String(port)}/`,
    expiresAt: new Date(Date.now() + 3000).toISOString(),
  });
  const runId = await draft();
  await runs.approve(runId);
  const url = await untilReady(runId);
  preview.mockImplementation(() => address(port));
  await runs.until("it has another address", async () => {
    expect(await ask(runId)).toEqual({ state: "ready", url });
    return preview.mock.calls.length > 1;
  });
  await runs.stop(runId);
});

it("does not send anyone to an address whose time is up", async () => {
  const { port } = app.address() as AddressInfo;
  const { url } = await address(port);
  preview.mockResolvedValue({ url, expiresAt: new Date(Date.now() + 1500).toISOString() });
  const runId = await draft();
  await runs.approve(runId);
  await untilReady(runId);
  preview.mockRejectedValue(new Error("The provider is down"));
  await new Promise((resolve) => setTimeout(resolve, 1600));
  expect(await ask(runId)).toEqual({ state: "starting" });
  preview.mockImplementation(() => address(port));
  await untilReady(runId);
  await runs.stop(runId);
});

it("does not run a command that holds a secret", async () => {
  const runId = await draft();
  await database.pool.query("update repo set preview_command = $2 where id = $1", [
    runId,
    `API_TOKEN=abcd1234efgh5678 pnpm dev ${runId}`,
  ]);
  await runs.approve(runId);
  await runs.untilEvent(runId, "agent.action_started");
  expect(await ask(runId)).toEqual({ state: "failed" });
  expect(starts).toEqual([]);
  await runs.stop(runId);
});

it("says when a repo has no preview, and when there is no such run", async () => {
  const runId = randomUUID();
  world.script(runId, { attempts: [endless()] });
  await runs.draft(runId);
  expect(await ask(runId)).toEqual({ state: "none" });
  expect((await post(randomUUID())).status).toBe(404);
});

it("cannot be asked for by another website", async () => {
  const runId = await draft();
  expect((await post(runId, { origin: "https://evil.example" })).status).toBe(403);
  expect((await post(runId, { origin: WEB })).status).toBe(200);
  expect((await fetch(`${api.url}/runs/${runId}/preview`)).status).toBe(405);
});
