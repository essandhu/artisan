import { randomUUID } from "node:crypto";

import type { Brief, Drafting } from "@artisan/core";
import {
  DEFAULT_LIMITS,
  startApi,
  startControlPlane,
  type Api,
  type ControlPlane,
} from "@artisan/control-plane";
import { readRunBudget } from "@artisan/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { everySecret, MARK } from "../../../packages/core/test/secrets.ts";
import { useDatabase } from "../../../packages/db/test/test-database.ts";
import { plainDraft } from "../dev/plain-brief-writer.ts";
import { useRuns } from "./runs.ts";
import { SETUP, TIMING } from "./setup.ts";
import { agent, finished, World } from "./world.ts";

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
    timing: TIMING,
  });
  api = await startApi({ plane, userId: "erick", port: 0 });
});
afterAll(async () => {
  await api.close();
  await plane.shutdown();
});
const runs = useRuns(database.pool, () => plane);

const tokens = { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 };
const PAID = { microUsd: 700, tokens };
const fails = (more: Partial<Extract<Drafting, { outcome: "failed" }>> = {}): Drafting => ({
  ...{ outcome: "failed", reason: "Claude refused.", isPassing: false, cost: PAID },
  ...more,
});
const allTypes = async (runId: string) => (await runs.events(runId)).map(({ type }) => type);
const drafts = async (runId: string) =>
  (await runs.events(runId)).filter(({ type }) => type === "attempt.started").length;
const spent = async (runId: string) => {
  const { spentMicroUsd, heldMicroUsd } = await readRunBudget(database.pool, runId);
  return { spentMicroUsd, heldMicroUsd };
};
/** A draft that waits, so that a test can do something meanwhile. */
const held = (text: string) => {
  const { promise: isAsked, resolve: asks } = Promise.withResolvers<undefined>();
  const { promise, resolve: release } = Promise.withResolvers<undefined>();
  world.scriptDraft(text, {
    send: async (sources) => {
      asks(undefined);
      await promise;
      return { outcome: "drafted", draft: plainDraft(sources), cost: PAID };
    },
  });
  return {
    isAsked,
    release: () => {
      release(undefined);
    },
  };
};

describe("drafting", () => {
  it("makes a brief from what was typed, which the agent and the pull request get", async () => {
    const text = "Export the orders\nKeep the column order.";
    world.scriptDraft(text, {
      send: (sources) =>
        Promise.resolve({
          outcome: "drafted",
          cost: PAID,
          draft: {
            ...plainDraft(sources),
            title: "Add an export",
            criteria: [{ text: "A test passes", source: "", quote: "" }],
            constraints: [{ text: "Same order", source: "s1", quote: "Keep the column order" }],
            questions: [{ text: "Which separator?", source: "", quote: "" }],
          },
        }),
    });
    world.script("typed", { attempts: [agent(finished())] });
    await runs.create("typed", text);
    await runs.untilStatus("typed", "awaiting_approval");
    expect(await allTypes("typed")).toEqual([
      ...["run.created", "attempt.started", "spend.recorded", "attempt.finished"],
      "run.brief_ready",
    ]);
    const [, started] = await runs.events("typed");
    expect(started).toMatchObject({
      attemptId: "draft-1",
      payload: { role: "brief-writer", model: "fake-writer", reservedMicroUsd: 200_000 },
    });
    expect(await spent("typed")).toEqual({ spentMicroUsd: 700, heldMicroUsd: 0 });

    await runs.approve("typed");
    await runs.untilOpen("typed");
    const [work] = world.workOf("typed");
    expect(work?.idempotencyKey).toBe("typed/attempt-1");
    expect(work?.acceptanceCriteria).toEqual([{ id: "a1", text: "A test passes" }]);
    for (const part of ["Same order", "Which separator?", JSON.stringify(text)]) {
      expect(work?.instructions).toContain(part);
    }
    expect(world.pullRequests.get("artisan/typed")?.title).toBe("Add an export");
  });

  it("happens once, however often the run is created", async () => {
    const text = "Created often";
    const { release } = held(text);
    await Promise.all([runs.create("often", text), runs.create("often", text)]);
    await runs.create("often", text);
    release();
    await runs.untilStatus("often", "awaiting_approval");
    await runs.create("often", text);
    expect(world.drafted.get(text)).toBe(1);
    expect(await drafts("often")).toBe(1);
  });

  it("offers the brief that was under way when a person asked for a pause", async () => {
    const { isAsked, release } = held("Paused meanwhile");
    await runs.create("pause-draft", "Paused meanwhile");
    await isAsked;
    await runs.pause("pause-draft");
    release();
    await runs.untilStatus("pause-draft", "awaiting_approval");
    expect(await allTypes("pause-draft")).not.toContain("run.paused");
  });

  it("stops after the request that is under way, and counts its cost", async () => {
    const { isAsked, release } = held("Stopped meanwhile");
    await runs.create("stop-draft", "Stopped meanwhile");
    await isAsked;
    await runs.stop("stop-draft");
    release();
    await runs.untilStatus("stop-draft", "stopped");
    expect(await allTypes("stop-draft")).not.toContain("run.brief_ready");
    expect(await spent("stop-draft")).toEqual({ spentMicroUsd: 700, heldMicroUsd: 0 });
  });

  it.each(["pause", "stop"] as const)(
    "sends nothing more once a %s was asked for, while counting or before another try",
    async (request) => {
      const ends = request === "pause" ? "paused" : "stopped";
      const free = fails({ reason: "Overloaded", isPassing: true, cost: { microUsd: 0 } });
      let counts = 0;
      for (const when of ["counting", "trying"] as const) {
        const runId = `${request}-${when}`;
        const { promise: isReached, resolve: reach } = Promise.withResolvers<undefined>();
        const { promise: isReleased, resolve: release } = Promise.withResolvers<undefined>();
        const wait = async () => {
          reach(undefined);
          await isReleased;
        };
        world.scriptDraft(runId, {
          prepare: async () => {
            if (when === "counting") await wait();
            else counts++;
            return undefined;
          },
          send: async () => {
            await wait();
            return free;
          },
        });
        await runs.create(runId, runId);
        await isReached;
        await runs[request](runId);
        release(undefined);
        await runs.untilStatus(runId, ends);
        expect(await spent(runId)).toEqual({ spentMicroUsd: 0, heldMicroUsd: 0 });
      }
      expect(world.drafted.get(`${request}-counting`)).toBeUndefined();
      expect([world.drafted.get(`${request}-trying`), counts]).toEqual([1, 1]);
    },
  );

  it("pauses after a failure that cost something, and tries again when resumed", async () => {
    let tries = 0;
    world.scriptDraft("Refused once", {
      send: () => Promise.resolve(tries++ === 0 ? fails() : undefined),
    });
    await runs.create("refused-once", "Refused once");
    expect(await runs.whyPaused("refused-once")).toMatchObject({
      ...{ reason: "internal_error", resumeTo: "drafting" },
      explanation: expect.stringContaining("Claude refused.") as string,
    });
    expect(tries).toBe(1);
    expect(await spent("refused-once")).toEqual({ spentMicroUsd: 700, heldMicroUsd: 0 });
    await runs.resume("refused-once");
    await runs.untilStatus("refused-once", "awaiting_approval");
    expect(await drafts("refused-once")).toBe(2);
  });

  it("counts the most that a request can cost when it is not known, and says so", async () => {
    world.scriptDraft("Cut off", {
      maxMicroUsd: 17_000,
      send: () => Promise.resolve(fails({ reason: "It was cut off.", cost: { microUsd: 17_000 } })),
    });
    await runs.create("cut-off", "Cut off");
    expect((await runs.whyPaused("cut-off")).explanation).toContain("$0.017 is counted");
    expect(await spent("cut-off")).toEqual({ spentMicroUsd: 17_000, heldMicroUsd: 0 });
  });

  it("tries again by itself after a failure that was free", async () => {
    let [counts, sends] = [0, 0];
    const free = fails({ reason: "Overloaded", isPassing: true, cost: { microUsd: 0 } });
    world.scriptDraft("Busy", {
      prepare: () =>
        Promise.resolve(
          counts++ === 0 ? { isReady: false, why: "unavailable", reason: "Overloaded" } : undefined,
        ),
      send: () => Promise.resolve(sends++ === 0 ? free : undefined),
    });
    await runs.create("busy", "Busy");
    await runs.untilStatus("busy", "awaiting_approval");
    expect([counts, sends]).toEqual([3, 2]);
    expect(await drafts("busy")).toBe(1);

    world.scriptDraft("Down", { send: () => Promise.resolve(free) });
    await runs.create("down", "Down");
    expect(await runs.whyPaused("down")).toMatchObject({ resumeTo: "drafting" });
    expect(await spent("down")).toEqual({ spentMicroUsd: 0, heldMicroUsd: 0 });
  });

  it("says what to do about material that is too long", async () => {
    world.scriptDraft("Long", {
      prepare: () =>
        Promise.resolve({ isReady: false, why: "too_large", reason: "This is too long." }),
    });
    await runs.create("long", "Long");
    expect(await runs.whyPaused("long")).toMatchObject({
      ...{ reason: "inputs_unusable", resumeTo: "drafting" },
      explanation: "This is too long. Stop this run, and start another with less.",
    });
    expect(world.drafted.get("Long")).toBeUndefined();
  });

  it("sends no request that could cost more than the run has left", async () => {
    world.scriptDraft("Dear", { maxMicroUsd: 100_000 });
    await runs.create("dear", "Dear", { ...DEFAULT_LIMITS, microUsd: 60_000 });
    const why = { reason: "run_limit", neededMicroUsd: 100_000, resumeTo: "drafting" };
    expect(await runs.whyPaused("dear")).toMatchObject(why);
    await runs.resume("dear");
    await runs.untilEvent("dear", "run.paused", 2);
    expect(world.drafted.get("Dear")).toBeUndefined();
    expect(await drafts("dear")).toBe(1);

    await runs.limit("dear", DEFAULT_LIMITS);
    await runs.resume("dear");
    await runs.untilStatus("dear", "awaiting_approval");
  });

  it("stores no secret from a draft or from what went wrong", async () => {
    world.scriptDraft("Leaks", {
      send: (sources) => {
        const item = { text: everySecret, source: "s1", quote: everySecret };
        const draft = { ...plainDraft(sources), title: everySecret, goal: item, criteria: [item] };
        return Promise.resolve({ outcome: "drafted", draft, cost: PAID });
      },
    });
    world.scriptDraft("Leaks too", {
      send: () => Promise.resolve(fails({ reason: everySecret })),
    });
    await runs.create("leaks", "Leaks");
    await runs.create("leaks-too", "Leaks too");
    await runs.untilStatus("leaks", "awaiting_approval");
    await runs.whyPaused("leaks-too");
    for (const table of ["brief", "event", "dbos.operation_outputs", "dbos.workflow_status"]) {
      const { rows } = await database.pool.query<{ text: string }>(
        `select coalesce(string_agg(t::text, ' '), '') as text from ${table} t`,
      );
      expect(rows[0]?.text).not.toBe("");
      expect(rows[0]?.text.includes(MARK)).toBe(false);
    }
  });
});

describe("a brief through the API", () => {
  const read = (runId: string) => fetch(`${api.url}/runs/${runId}/brief`);
  const send = (path: string, body: unknown, key: string = randomUUID()) =>
    fetch(`${api.url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify(body),
    });
  const refusal = async (response: Response) => {
    const { error } = (await response.json()) as { error: { code: string } };
    return [response.status, error.code];
  };
  const edit = {
    ...{ briefVersion: 1, title: "A better title", goal: "Add CSV export" },
    criteria: [{ text: "Quotes are escaped" }],
    ...{ constraints: [], references: [], questions: [] },
  };

  it("can be read, edited once per key, and approved", async () => {
    const runId = randomUUID();
    world.script(runId, { attempts: [agent(finished())] });
    await runs.draft(runId);
    const first = (await (await read(runId)).json()) as { version: number; brief: Brief };
    expect(first).toMatchObject({
      version: 1,
      brief: {
        title: "Add CSV export",
        goal: { from: { kind: "quoted", source: "s1", quote: "Add CSV export" } },
        sources: [{ id: "s1", trust: "user" }],
      },
    });

    const key = randomUUID();
    for (let i = 0; i < 2; i++) {
      expect((await send(`/runs/${runId}/brief`, edit, key)).status).toBe(204);
    }
    expect(await (await read(runId)).json()).toEqual({
      version: 2,
      brief: {
        ...first.brief,
        title: "A better title",
        criteria: [{ id: "a1", text: "Quotes are escaped", from: { kind: "edited" } }],
      },
    });
    expect((await runs.events(runId)).at(-1)).toMatchObject({
      ...{ type: "brief.edited", actor: { kind: "user", id: "erick" } },
      payload: { version: 2, replaces: 1 },
    });

    // Someone else has the version before in front of them.
    expect(await refusal(await send(`/runs/${runId}/brief`, edit))).toEqual([409, "stale_brief"]);
    const approval = { briefVersion: 1, limits: DEFAULT_LIMITS };
    expect(await refusal(await send(`/runs/${runId}/approve`, approval))).toEqual([
      409,
      "stale_brief",
    ]);
    await send(`/runs/${runId}/approve`, { ...approval, briefVersion: 2 });
    await runs.untilOpen(runId);
    expect(world.pullRequests.get(`artisan/${runId}`)?.title).toBe("A better title");
    expect(world.workOf(runId)[0]?.acceptanceCriteria).toEqual([
      { id: "a1", text: "Quotes are escaped" },
    ]);
    const late = send(`/runs/${runId}/brief`, { ...edit, briefVersion: 2 });
    expect(await refusal(await late)).toEqual([409, "not_allowed_now"]);
  });

  it("is refused when there is none, it is old, or an edit is not valid", async () => {
    const runId = randomUUID();
    const { release } = held("No brief yet");
    await runs.create(runId, "No brief yet");
    expect(await refusal(await read(runId))).toEqual([404, "no_brief"]);
    expect(await refusal(await send(`/runs/${runId}/brief`, edit))).toEqual([404, "no_brief"]);
    release();
    await runs.untilStatus(runId, "awaiting_approval");
    expect(await refusal(await read(randomUUID()))).toEqual([404, "unknown_run"]);
    const forged = { ...edit, criteria: [{ text: "Mine", from: { kind: "quoted" } }] };
    for (const body of [
      { ...edit, goal: " " },
      { ...edit, title: "Two\nlines" },
      { ...edit, title: " " },
      forged,
    ]) {
      const refused = await refusal(await send(`/runs/${runId}/brief`, body));
      expect(refused).toEqual([400, "invalid_request"]);
    }
    const old = randomUUID();
    await database.pool.query(
      `insert into run (id, repo_id, status, limit_micro_usd, limit_minutes, limit_sandboxes,
         last_seq, created_at, updated_at)
       values ($1, 'repo-1', 'stopped', 1, 1, 1, 1, now(), now())`,
      [old],
    );
    await database.pool.query(
      "insert into brief (run_id, version, content, created_at) values ($1, 1, $2, now())",
      [old, { goal: "From before" }],
    );
    expect(await refusal(await read(old))).toEqual([409, "old_brief"]);
  });

  it("starts only from typed text so far", async () => {
    const image = { kind: "image", artifact: { id: "a", mediaType: "image/png" } };
    const inputs = [{ kind: "text", text: "Like this" }, image];
    const refused = await send("/runs", { repoId: "repo-1", inputs });
    expect([await refusal(refused), (await send("/runs", { repoId: "repo-1" })).status]).toEqual([
      [400, "unsupported_input"],
      400,
    ]);
  });
});
