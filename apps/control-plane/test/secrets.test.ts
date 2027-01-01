import { randomUUID } from "node:crypto";

import { holdSecrets } from "@artisan/core";
import { startApi, startControlPlane, type Api, type ControlPlane } from "@artisan/control-plane";
import { readArtifact, readRunFeed } from "@artisan/db";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import {
  everySecret as everyKnownSecret,
  MARK,
  secrets,
} from "../../../packages/core/test/secrets.ts";
import { useDatabase } from "../../../packages/db/test/test-database.ts";
import { useRuns } from "./runs.ts";
import { SETUP, TIMING } from "./setup.ts";
import { agent, finished, usage, World } from "./world.ts";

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
const [, token = ""] = secrets["a GitHub token"] ?? [];
/** A key of the harness itself, which has no shape that gives it away. */
const heldKey = `held-${MARK}-without-a-shape`;
holdSecrets([heldKey]);
const everySecret = `${everyKnownSecret}\nThe key is ${heldKey}`;

/** Every row of every table, DBOS's included, as text. */
async function everything(): Promise<Map<string, string>> {
  const tables = await database.pool.query<{ name: string }>(
    `select format('%I.%I', schemaname, tablename) as name from pg_tables
     where schemaname not in ('pg_catalog', 'information_schema')`,
  );
  const found = new Map<string, string>();
  for (const { name } of tables.rows) {
    const { rows } = await database.pool.query<{ row: Record<string, unknown> }>(
      `select to_jsonb(t) as row from ${name} t`,
    );
    // Bytes come out as hex.
    const text = JSON.stringify(rows).replace(/\\\\x([0-9a-f]+)/g, (_, hex: string) =>
      Buffer.from(hex, "hex").toString("latin1"),
    );
    found.set(name, text);
  }
  return found;
}

const post = (path: string, body: unknown, key: string = randomUUID()) =>
  fetch(`${api.url}${path}`, {
    method: "POST",
    headers: { "idempotency-key": key },
    body: JSON.stringify(body),
  });

it("stores no known secret in any table, whoever wrote it", async () => {
  const runId = randomUUID();
  const summary = `Run it with ${token}`;
  const transcript = { id: "transcript-1", mediaType: "text/plain" };
  world.script(runId, {
    attempts: [
      agent(
        { type: "action_started", actionId: token, kind: "command", summary },
        usage(1000),
        {
          type: "action_finished",
          actionId: token,
          outcome: "ok",
        },
        { type: "text", text: everySecret },
        finished(),
      ),
      agent({ type: "finished", outcome: "needs_input", question: `Why? ${everySecret}` }),
      agent({
        type: "finished",
        outcome: "failed",
        transcript,
        failure: { code: "other", message: `It broke. ${token}` },
      }),
      agent(finished()),
    ],
    check: (process) => {
      process.stdout(`Checked. ${everySecret}\n`);
      return 1;
    },
  });

  await database.pool.query(
    `insert into repo (id, owner, name, default_branch, check_command)
     values ($1, 'acme', $1, 'main', $2)`,
    [runId, `pnpm check ${runId}`],
  );
  // A person types them into everything that takes text.
  const inputs = [{ kind: "text", text: `Typed. ${everySecret}` }];
  expect((await post("/runs", { repoId: runId, inputs }, runId)).status).toBe(201);
  await runs.untilStatus(runId, "awaiting_approval");
  await runs.approve(runId);
  // The first agent's work fails its check, and the second one asks a question.
  expect(await runs.whyPaused(runId)).toMatchObject({ reason: "question" });
  const sent = await post(`/runs/${runId}/messages`, { text: `Told. ${everySecret}` });
  expect(sent.status).toBe(204);
  await runs.resume(runId);
  await runs.untilEvent(runId, "run.paused", 2);

  // An error from outside can repeat what it was given. This one is cut short in the middle of one.
  const { sandboxes } = world;
  const create = sandboxes.create.bind(sandboxes);
  sandboxes.create = () => Promise.reject(new Error(`${".".repeat(980)} ${token}`));
  try {
    await runs.resume(runId);
    await runs.untilEvent(runId, "run.paused", 3);
  } finally {
    sandboxes.create = create;
  }

  const tables = await everything();
  for (const [name, text] of tables) {
    const at = text.indexOf(MARK);
    expect(at === -1 ? "" : `${name}: ${text.slice(Math.max(0, at - 200), at + 20)}`).toBe("");
  }
  // This only proves something if the text was there to be cleaned.
  const all = [...tables].filter(([, text]) => text.includes("[removed]")).map(([name]) => name);
  expect(all).toEqual(
    expect.arrayContaining([
      ...["public.event", "public.brief", "public.attempt", "public.artifact"],
      "public.agent_text",
    ]),
  );
  expect(all.some((name) => name.includes("dbos"))).toBe(true);
  // What the agents are told comes from what was stored.
  expect(JSON.stringify(world.workOf(runId))).toContain("Told. ");
  expect(JSON.stringify(world.workOf(runId))).not.toContain(MARK);
  // The two reports of one action still belong together.
  const [began] = await runs.find(runId, "agent.action_started");
  const [ended] = await runs.find(runId, "agent.action_finished");
  expect(ended?.payload.actionId).toBe(began?.payload.actionId);
});

it("refuses a secret as the id or key of a command, before anything is stored", async () => {
  await runs.draft("ids");
  const user = { runId: "ids", userId: "erick" };
  for (const command of [
    () => plane.pauseRun(token, user),
    () => plane.stopRun("key", { ...user, runId: token }),
    () => plane.stopRun("key", { ...user, userId: token }),
    () => plane.steerRun({ ...user, messageId: token, text: "Hello" }),
    () => plane.createRun({ ...user, runId: token, repoId: "repo-1", inputs: [] }),
    () => plane.changeMonthLimit(token, { userId: "erick", microUsd: 1 }),
  ]) {
    await expect(command()).rejects.toMatchObject({ name: "SecretInIdError" });
  }
  expect(JSON.stringify([...(await everything())]).includes(MARK)).toBe(false);
});

it("runs nothing for a repo whose check command holds a secret, until that is fixed", async () => {
  const setCommand = (runId: string, command: string) =>
    database.pool.query("update repo set check_command = $2 where id = $1", [runId, command]);
  world.script("command", { attempts: [agent(finished())] });
  await runs.draft("command");
  // Nothing writes a repo's settings yet, so this test puts the token there itself.
  await setCommand("command", `TOKEN=${token} pnpm check command`);
  await runs.approve("command");
  const why = await runs.whyPaused("command");
  expect(why.explanation).toContain("check command");
  expect(why.resumeTo).toBe("running");
  // Found before any money is spent on work that could not be checked.
  expect(await runs.types("command")).not.toContain("attempt.started");
  const tables = await everything();
  tables.delete("public.repo");
  expect(JSON.stringify([...tables]).includes(MARK)).toBe(false);

  // The same if it is changed while the agent works.
  world.script("command", {
    attempts: [agent(finished())],
    whileLoading: async () => {
      await setCommand("command", "postgres://app:secret@localhost/app pnpm check command");
    },
  });
  await setCommand("command", "pnpm check command");
  await runs.resume("command");
  await runs.untilEvent("command", "run.paused", 2);
  expect(await runs.whyPaused("command")).toMatchObject({ resumeTo: "checking" });
  expect(await runs.types("command")).not.toContain("check.started");
  world.script("command", { attempts: [] });
  await setCommand("command", "pnpm check command");
  await runs.resume("command");
  await runs.untilOpen("command");
});

it("keeps no part of a secret that a long check printed where its output is cut", async () => {
  // The last 100,000 bytes begin inside the token.
  const rest = 100_000 - Math.floor(token.length / 2);
  world.script("long-output", {
    attempts: [
      agent(finished()),
      agent({ type: "finished", outcome: "needs_input", question: "?" }),
    ],
    check: (process) => {
      for (let i = 0; i < 300; i++) process.stdout("x".repeat(1000));
      process.stdout(` ${token.slice(0, 10)}`);
      process.stdout(token.slice(10));
      process.stdout(" ".padEnd(rest, "."));
      return 1;
    },
  });
  await runs.begin("long-output");
  await runs.whyPaused("long-output");
  const log = Buffer.from((await readArtifact(database.pool, "long-output", "check-1-log")) ?? []);
  expect(log.toString()).toBe(" ".padEnd(rest, "."));
});

it("stores no part of a secret that an agent wrote in pieces", async () => {
  // Any part of a secret in the examples.
  const PART = /LEAK|EAK7|aB3|3dE|dE5/;
  const pieces = everySecret.match(/[^]{1,9}/g) ?? [];
  world.script("in-pieces", {
    attempts: [
      agent(
        ...pieces.flatMap((text, i) => [
          { type: "text" as const, text },
          // What does not end a text must not split a secret either.
          ...(i % 5 === 0 ? [usage(i)] : []),
        ]),
        { type: "text", text: "\nNow the checks." },
        { type: "action_started", actionId: "a", kind: "command", summary: "Check" },
        // An agent that is stopped can be cut off in the middle of one.
        { type: "text", text: `The token is ${token.slice(0, 20)}` },
        { type: "finished", outcome: "interrupted" },
      ),
    ],
  });
  await runs.begin("in-pieces");
  await runs.whyPaused("in-pieces");

  const feed = await readRunFeed(database.pool, "in-pieces", { seq: 0, part: 0 });
  const texts = feed.flatMap((item) => ("text" in item ? [item.text.text] : []));
  expect(texts.join("")).not.toMatch(PART);
  expect(texts.join("").match(/\[removed\]/g)?.length).toBeGreaterThan(50);
  expect(texts.at(-2)).toMatch(/\nNow the checks\.$/);
  expect(texts.at(-1)).toBe("The token is ");
  for (const [name, text] of await everything())
    expect([name, PART.test(text)]).toEqual([name, false]);
});
