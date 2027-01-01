import { randomUUID } from "node:crypto";

import type { MonthBudget, NewRepo, RepoDetails, RepoSettings, RunList } from "@artisan/core";
import { startApi, startControlPlane, type Api, type ControlPlane } from "@artisan/control-plane";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { useDatabase } from "../../../packages/db/test/test-database.ts";
import { useRuns } from "./runs.ts";
import { SETUP, TIMING } from "./setup.ts";
import { agent, endless, finished, World } from "./world.ts";

// Many steps, each with several transactions, can be slow on a busy machine.
vi.setConfig({ testTimeout: 20_000 });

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
  api = await startApi({ plane, userId: "erick", port: 0 });
});
afterAll(async () => {
  await api.close();
  await plane.shutdown();
});
const runs = useRuns(database.pool, () => plane);

const SETTINGS: RepoSettings = {
  defaultBranch: "main",
  checkCommand: "pnpm check",
  preview: { command: "pnpm dev", port: 3000 },
  allowedHosts: ["registry.npmjs.org"],
  lookups: { sites: ["react.dev"], isWholeWeb: false, perAttempt: 5 },
};
const post = (path: string, body: unknown, key: string = randomUUID()) =>
  fetch(`${api.url}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify(body),
  });
const get = async <T>(path: string) => {
  const answer = await fetch(`${api.url}${path}`);
  expect(answer.status).toBe(200);
  return (await answer.json()) as T;
};
const add = (more: Partial<NewRepo> = {}, key?: string) =>
  post("/repos", { owner: "acme", name: `r${randomUUID()}`, settings: SETTINGS, ...more }, key);
const pathOf = (id: string) => `/repos/${encodeURIComponent(id)}`;
const added = async (more?: Partial<NewRepo>) => {
  const answer = await add(more);
  expect(answer.status).toBe(201);
  return ((await answer.json()) as { id: string }).id;
};
const refusal = async (answer: Response) => {
  const { error } = (await answer.json()) as { error: { code: string; message: string } };
  return { status: answer.status, ...error };
};

it("adds a repo once, and gives back every setting", async () => {
  const key = randomUUID();
  const repo = { owner: "Acme", name: "reading.list" };
  for (let tries = 0; tries < 2; tries++) {
    const answer = await add(repo, key);
    expect([answer.status, await answer.json()]).toEqual([201, { id: "Acme/reading.list" }]);
  }
  expect(await get(pathOf("Acme/reading.list"))).toEqual({
    ...{ id: "Acme/reading.list", ...repo, version: 1, settings: SETTINGS },
  });
  // GitHub does not tell capital letters from small ones.
  expect(await refusal(await add({ owner: "acme", name: "Reading.List" }))).toMatchObject({
    ...{ status: 409, code: "repo_exists" },
  });
});

it("changes every setting, once for each key, and undoes nobody's change", async () => {
  const id = await added();
  const settings: RepoSettings = {
    defaultBranch: "release/2",
    checkCommand: "make test",
    preview: null,
    allowedHosts: [],
    lookups: { sites: [], isWholeWeb: true, perAttempt: 0 },
  };
  const key = randomUUID();
  expect((await post(pathOf(id), { version: 1, settings }, key)).status).toBe(204);
  expect((await post(pathOf(id), { version: 1, settings }, key)).status).toBe(204);
  expect(await get<RepoDetails>(pathOf(id))).toMatchObject({ version: 2, settings });

  const late = await post(pathOf(id), { version: 1, settings: SETTINGS });
  expect(await refusal(late)).toMatchObject({ status: 409, code: "stale_repo" });
  expect(await get<RepoDetails>(pathOf(id))).toMatchObject({ version: 2, settings });

  const nowhere = await post(pathOf("acme/none"), { version: 1, settings });
  expect(await refusal(nowhere)).toMatchObject({ status: 404, code: "unknown_repo" });
  expect((await fetch(`${api.url}${pathOf("acme/none")}`)).status).toBe(404);
});

it("lets the next run use what was saved", async () => {
  const id = await added();
  await post(pathOf(id), {
    version: 1,
    settings: { ...SETTINGS, checkCommand: "pnpm check books" },
  });
  const runId = randomUUID();
  world.script(runId, { attempts: [agent(finished())] });
  await plane.createRun({
    ...{ runId, userId: "erick", repoId: id, inputs: [{ kind: "text", text: "Add search" }] },
  });
  await runs.untilStatus(runId, "awaiting_approval");
  await runs.approve(runId);
  await runs.untilStatus(runId, "pull_request_open");
  const check = (await runs.events(runId)).find(({ type }) => type === "check.started");
  expect(check?.payload).toMatchObject({ command: "pnpm check books" });
});

it("keeps the main branch while work that started from it is unfinished", async () => {
  const id = await added();
  const change = (version: number, settings: Partial<RepoSettings>) =>
    post(pathOf(id), { version, settings: { ...SETTINGS, ...settings } });
  const runId = randomUUID();
  await plane.createRun({
    ...{ runId, userId: "erick", repoId: id, inputs: [{ kind: "text", text: "Add search" }] },
  });
  await runs.untilStatus(runId, "awaiting_approval");
  // No code is loaded before the approval, so nothing has started from a branch yet.
  expect((await change(1, { defaultBranch: "next" })).status).toBe(204);

  world.script(runId, { attempts: [endless()] });
  await runs.approve(runId);
  await runs.untilStatus(runId, "running");
  const refused = await change(2, { defaultBranch: "release/2" });
  expect(await refusal(refused)).toMatchObject({ status: 409, code: "branch_in_use" });
  // Someone with old settings hears of that first.
  expect(await refusal(await change(1, { defaultBranch: "release/2" }))).toMatchObject({
    code: "stale_repo",
  });
  const other = { defaultBranch: "next", checkCommand: "pnpm check books" };
  expect((await change(2, other)).status).toBe(204);

  await runs.stop(runId);
  await runs.untilStatus(runId, "stopped");
  expect((await change(3, { defaultBranch: "release/2" })).status).toBe(204);
});

it("lets the main branch change for a run that has no work yet", async () => {
  const id = await added();
  const change = (version: number, defaultBranch: string) =>
    post(pathOf(id), { version, settings: { ...SETTINGS, defaultBranch } });
  const create = (runId: string, text: string) =>
    plane.createRun({ runId, userId: "erick", repoId: id, inputs: [{ kind: "text", text }] });

  const drafting = randomUUID();
  const held = Promise.withResolvers<undefined>();
  world.scriptDraft("Wait with this", {
    prepare: async () => {
      await held.promise;
      return undefined;
    },
  });
  await create(drafting, "Wait with this");
  await runs.pause(drafting);
  held.resolve(undefined);
  await runs.untilStatus(drafting, "paused");
  expect((await change(1, "master")).status).toBe(204);

  // The branch does not exist, so the run cannot begin until someone corrects it.
  world.script(id, {
    attempts: [],
    whileLoading: () => Promise.reject(new Error("There is no branch master")),
  });
  const runId = randomUUID();
  const asks = agent({ type: "finished", outcome: "needs_input", question: "Which list?" });
  world.script(runId, { attempts: [asks, endless()] });
  await create(runId, "Add search");
  await runs.untilStatus(runId, "awaiting_approval");
  await runs.approve(runId);
  await runs.untilStatus(runId, "paused");
  expect((await change(2, "trunk")).status).toBe(204);

  world.script(id, { attempts: [] });
  await runs.resume(runId);
  expect(await runs.whyPaused(runId)).toMatchObject({ reason: "question" });
  // By now it has work of its own.
  expect(await refusal(await change(3, "main"))).toMatchObject({ code: "branch_in_use" });
});

it.each<[string, Partial<RepoSettings>]>([
  ["the check", { checkCommand: "API_TOKEN=abcd1234efgh5678 pnpm check" }],
  ["the preview", { preview: { command: "DB_PASSWORD=hunter2hunter2 pnpm dev", port: 3000 } }],
  ["a branch", { defaultBranch: `ghp_${"a1B2".repeat(9)}` }],
])("refuses a secret in %s, and saves nothing", async (_, change) => {
  const settings = { ...SETTINGS, ...change };
  const id = await added();
  const name = `s${randomUUID()}`;
  for (const answer of [
    await add({ name, settings }),
    await post(pathOf(id), { version: 1, settings }),
  ]) {
    const { status, code, message } = await refusal(answer);
    expect([status, code]).toEqual([400, "secret_in_settings"]);
    expect(message).not.toMatch(/abcd1234|hunter2|a1B2/);
  }
  expect(await get<RepoDetails>(pathOf(id))).toMatchObject({ version: 1, settings: SETTINGS });
  expect((await fetch(`${api.url}${pathOf(`acme/${name}`)}`)).status).toBe(404);
});

it("refuses a repo name that holds a secret, and saves nothing", async () => {
  const name = `ghp_${"a1B2".repeat(9)}`;
  const { status, code, message } = await refusal(await add({ name }));
  expect([status, code]).toEqual([400, "secret_in_settings"]);
  expect(message).not.toContain(name);
  expect((await fetch(`${api.url}${pathOf(`acme/${name}`)}`)).status).toBe(404);
});

it.each<[string, Partial<RepoSettings>]>([
  ["an empty check", { checkCommand: "  " }],
  ["a port that does not exist", { preview: { command: "pnpm dev", port: 70_000 } }],
  ["an address as a host", { allowedHosts: ["https://registry.npmjs.org"] }],
  ["a machine's number as a host", { allowedHosts: ["127.0.0.1"] }],
  ["a name of this machine", { allowedHosts: ["localhost"] }],
  ["a site with a path", { lookups: { ...SETTINGS.lookups, sites: ["react.dev/learn"] } }],
  ["too many questions", { lookups: { ...SETTINGS.lookups, perAttempt: 101 } }],
  ["an option as a branch", { defaultBranch: "--upload-pack=x" }],
  ["a branch that Git refuses", { defaultBranch: "a..b" }],
])("refuses %s", async (_, change) => {
  const answer = await add({ settings: { ...SETTINGS, ...change } });
  expect(await refusal(answer)).toMatchObject({ status: 400, code: "invalid_request" });
});

it("refuses a name that GitHub has not, and a host that gets a key", async () => {
  for (const name of ["..", "a/b", ""]) expect((await add({ name })).status).toBe(400);
  const settings = { ...SETTINGS, allowedHosts: ["api.anthropic.com"] };
  expect(await refusal(await add({ settings }))).toMatchObject({
    ...{ status: 400, code: "host_with_key" },
  });
  const id = await added();
  expect(await refusal(await post(pathOf(id), { version: 1, settings }))).toMatchObject({
    ...{ status: 400, code: "host_with_key" },
  });
  expect(await get<RepoDetails>(pathOf(id))).toMatchObject({ version: 1, settings: SETTINGS });
});

it("lists runs, the newest first, with what each is about and what it waits for", async () => {
  const id = await added();
  const begin = async (text: string) => {
    const runId = randomUUID();
    await plane.createRun({
      ...{ runId, userId: "erick", repoId: id, inputs: [{ kind: "text", text }] },
    });
    return runId;
  };
  const first = await begin("Sort the list\nby author");
  await runs.untilStatus(first, "awaiting_approval");
  const second = await begin("Add search");
  await runs.untilStatus(second, "awaiting_approval");
  world.script(second, { attempts: [endless()] });
  await runs.approve(second);
  await runs.untilStatus(second, "running");
  await plane.pauseRun(randomUUID(), { runId: second, userId: "erick" });
  await runs.untilStatus(second, "paused");

  const { runs: found, hasMore } = await get<RunList>("/runs?limit=2");
  expect(found.map((run) => run.id)).toEqual([second, first]);
  expect(hasMore).toBe(true);
  expect(found[0]).toMatchObject({
    ...{ repo: id, repoId: id, status: "paused", pause: "requested", requested: null },
    ...{ pullRequest: null, limitMicroUsd: 1_000_000 },
  });
  expect(found[1]).toMatchObject({ status: "awaiting_approval", pause: null });
  expect(found[1]?.title).toContain("Sort the list");

  const older = await get<RunList>(`/runs?limit=2&before=${second}`);
  expect(older.runs[0]?.id).toBe(first);
  expect((await fetch(`${api.url}/runs?limit=0`)).status).toBe(400);
  expect((await fetch(`${api.url}/runs?before=x`)).status).toBe(400);
  await runs.stop(second);

  world.script(first, { attempts: [agent(finished())] });
  await runs.approve(first);
  await runs.untilOpen(first);
  const number = world.pullRequests.size;
  const after = (await get<RunList>(`/runs?limit=1&before=${second}`)).runs[0];
  expect(after).toMatchObject({
    ...{ id: first, status: "pull_request_open" },
    pullRequest: { number, url: `https://github.com/acme/${id}/pull/${String(number)}` },
  });
});

it("says how much of the month's limit is used", async () => {
  await post("/month-limit", { microUsd: 30_000_000 });
  expect(await get<MonthBudget>("/month-limit")).toMatchObject({
    ...{ limitMicroUsd: 30_000_000, spentMicroUsd: expect.any(Number) as number },
  });
});
