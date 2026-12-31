// Starts the control plane with a fake agent and fake sandboxes, and offers a brief to approve. It
// spends nothing, and runs no real code.
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";

import { DEFAULT_LIMITS, startApi, startControlPlane } from "@artisan/control-plane";
import { DEFAULT_API_PORT } from "@artisan/core";
import { databaseUrl, inTransaction, migrate, recordRunEvent, saveBrief } from "@artisan/db";
import { recordings } from "@artisan/runner";
import { Client, Pool } from "pg";

import { fakeWorld } from "./fake-world.ts";

const { values } = parseArgs({
  options: {
    /** Where the web app is. */
    web: { type: "string", default: "http://localhost:3000" },
    port: { type: "string", default: process.env["ARTISAN_API_PORT"] || String(DEFAULT_API_PORT) },
    speed: { type: "string", default: "1" },
    /** An existing database to use, in place of the one for fake runs. Its monthly limit applies. */
    database: { type: "string" },
  },
});

const REPO = "sample-app";
const REQUEST = "Let people download the orders table as a CSV file.";
const userId = "you";

const attempt = recordings.succeeds.attempts.find(({ role }) => role === "implementer");
if (!attempt) throw new Error("The recording has no implementer");
const speed = Number(values.speed);
if (!(speed > 0)) throw new Error("--speed takes a number above 0");

const database = values.database ?? (await fakeDatabase());
const pool = new Pool({ connectionString: database });
await migrate(pool);
await pool.query(
  `insert into repo
     (id, owner, name, default_branch, check_command, preview_command, preview_port)
   values ($1, 'acme', $1, 'main', 'pnpm test', 'pnpm dev', 3000)
   -- An older version of this program made it without a preview.
   on conflict (id) do update set preview_command = 'pnpm dev', preview_port = 3000`,
  [REPO],
);

const plane = await startControlPlane({
  ...fakeWorld(attempt, speed),
  databaseUrl: database,
  model: "fake",
  sandbox: {
    source: { kind: "image", name: "fake" },
    resources: { cpus: 1, memoryGb: 1 },
  },
  agentNetwork: { allowedHosts: [], injectedCredentials: [] },
  checkNetwork: { allowedHosts: [] },
});
if (values.database === undefined) {
  // Only made-up money is spent there, so it must not run out. The key makes this happen only once.
  await plane.changeMonthLimit("fake-runs", { userId, microUsd: 1_000_000_000_000 });
}
const api = await startApi({ plane, userId, port: Number(values.port), origins: [values.web] });

await offerRun();
console.log("Press Enter for another run, or Ctrl+C to stop.");
const input = createInterface({ input: process.stdin });
input.on("line", () => {
  offerRun().catch((error: unknown) => {
    console.error("Could not offer a run:", error);
  });
});

let isClosing = false;
const close = async () => {
  // Pressing it again does not wait.
  if (isClosing) process.exit(1);
  isClosing = true;
  input.close();
  await api.close();
  await plane.shutdown();
  await pool.end();
  process.exit(0);
};
process.on("SIGINT", () => void close());
process.on("SIGTERM", () => void close());

/** Creates a run whose brief waits for approval. Task 12 adds the workflow that drafts one. */
async function offerRun(): Promise<void> {
  const runId = randomUUID();
  await plane.createRun({
    runId,
    userId,
    repoId: REPO,
    inputs: [{ kind: "text", text: REQUEST }],
    limits: DEFAULT_LIMITS,
  });
  await inTransaction(pool, async (tx) => {
    const briefVersion = await saveBrief(tx, runId, { goal: REQUEST });
    await recordRunEvent(tx, {
      type: "run.brief_ready",
      version: 1,
      runId,
      actor: { kind: "system", id: "fake" },
      payload: { briefVersion },
    });
  });
  console.log(`A fake run is waiting for approval: ${values.web}/runs/${runId}`);
}

/** Fake runs get a database of their own, so that made-up money never counts towards a real month. */
async function fakeDatabase(): Promise<string> {
  const url = new URL(databaseUrl());
  const client = new Client({ connectionString: url.href, connectionTimeoutMillis: 5000 });
  const name = `${url.pathname.slice(1)}_fake`;
  try {
    await client.connect();
    const { rowCount } = await client.query("select 1 from pg_database where datname = $1", [name]);
    if (rowCount === 0) await client.query(`create database ${client.escapeIdentifier(name)}`);
  } finally {
    await client.end();
  }
  url.pathname = `/${name}`;
  return url.href;
}
