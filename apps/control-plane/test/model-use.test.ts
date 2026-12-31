import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { fileURLToPath } from "node:url";

import { readModelUse, readRunBudget } from "@artisan/db";
import { expect, it } from "vitest";

import { useDatabase } from "../../../packages/db/test/test-database.ts";

const { pool, url } = useDatabase();
const HARNESS = fileURLToPath(new URL("./model-harness.ts", import.meta.url));

it("counts too much rather than too little when a harness is killed during a request", async () => {
  await pool.query(
    `insert into run (id, repo_id, status, limit_micro_usd, limit_minutes, limit_sandboxes,
       last_seq, created_at, updated_at)
     values ('run-1', 'repo-1', 'running', 1000000, 60, 8, 1, now(), now())`,
  );
  await pool.query(
    `insert into attempt (run_id, id, role, model, reserved_micro_usd, limit_minutes, started_at,
       finished_at, outcome)
     values ('run-1', 'attempt-1', 'implementer', 'claude-haiku-5-5', 1000000, 60, now(), null, null)`,
  );
  const model = createServer();
  await once(model.listen(0, "127.0.0.1"), "listening");
  const { port } = model.address() as AddressInfo;
  const args = [HARNESS, url, String(port), "run-1", "attempt-1"];
  const harness = spawn(process.execPath, args, { stdio: "inherit" });
  try {
    // The request is on its way, so its cost must be in the database by now.
    const [socket] = (await once(model, "connection")) as [Socket];
    harness.kill("SIGKILL");
    await once(harness, "exit");
    socket.destroy();
  } finally {
    harness.kill("SIGKILL");
    model.close();
  }

  // Recovery ends the attempt, and so frees what it had reserved.
  await pool.query(
    `update attempt set finished_at = now(), outcome = 'failed',
       failure = '{"code": "other", "message": "It was lost"}'`,
  );
  const use = await readModelUse(pool, "run-1", "attempt-1");
  expect(use.spentMicroUsd).toBe(0);
  // The most that 1,000 tokens of output can cost, and some input.
  expect(use.heldMicroUsd).toBeGreaterThan(500);
  // It goes on counting, although nothing ever said what the request cost.
  expect(await readRunBudget(pool, "run-1")).toMatchObject({
    heldMicroUsd: use.heldMicroUsd,
  });
});
