import { modelLedger, readArtifact } from "@artisan/db";
import { beforeAll, expect, it } from "vitest";

import { useDatabase } from "../../../packages/db/test/test-database.ts";
import { Outside } from "../src/outside.ts";
import { SETUP, TIMING } from "./setup.ts";
import { World } from "./world.ts";

const { pool } = useDatabase();
const world = new World();
const outside = new Outside(
  {
    ...SETUP,
    runner: world,
    sandboxes: world.sandboxes,
    code: world.code,
    integrator: world.integrator,
    briefWriter: world.briefWriter,
    issues: world.issues,
    timing: TIMING,
  },
  pool,
  modelLedger(pool),
);
beforeAll(async () => {
  await pool.query(
    `insert into run (id, repo_id, status, limit_micro_usd, limit_minutes, limit_sandboxes,
       last_seq, created_at, updated_at)
     values ('run-1', 'repo-1', 'checking', 1, 1, 1, 1, now(), now())`,
  );
});

const runCheck = async (checkId: string, maxSeconds: number) => {
  const check = { checkId, command: "pnpm check run-1", commit: "a".repeat(40), maxSeconds };
  const sandbox = await outside.createSandbox("run-1", { purpose: "checks", workId: checkId }, 1);
  const command = await outside.startCheck("run-1", sandbox, check);
  let exit = await outside.followCheck("run-1", check, command, 0);
  while (exit.kind === "running") exit = await outside.followCheck("run-1", check, command, 0);
  return { exit, log: await readArtifact(pool, "run-1", `${checkId}-log`) };
};

it("says when a check ran out of time, and keeps its output", async () => {
  world.script("run-1", {
    attempts: [],
    check: (process) => {
      process.stdout("still going");
      return new Promise(() => undefined);
    },
  });
  const { exit, log } = await runCheck("slow", 0.2);
  expect(exit).toMatchObject({ kind: "timed_out" });
  expect(new TextDecoder().decode(log)).toBe("still going");
});

it("keeps the last 100 KB of a check's output", async () => {
  world.script("run-1", {
    attempts: [],
    check: (process) => {
      for (let i = 0; i < 300; i++) process.stdout(`${String(i)}\n`.padStart(1000, "."));
      process.stderr("the end");
      return 3;
    },
  });
  const { exit, log } = await runCheck("long", 10);
  expect(exit).toMatchObject({ kind: "exited", code: 3 });
  expect(log).toHaveLength(100_000);
  expect(new TextDecoder().decode(log).endsWith("299\nthe end")).toBe(true);
});
