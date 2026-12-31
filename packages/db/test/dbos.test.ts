import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

import { readRunEvents } from "@artisan/db";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { afterAll, beforeAll, expect, it } from "vitest";

import { startDbos } from "./dbos-app.ts";
import { useDatabase } from "./test-database.ts";

const database = useDatabase();
const types = async (runId: string) =>
  (await readRunEvents(database.pool, runId)).map((event) => event.type);

const crash = async (runId: string) => {
  const script = fileURLToPath(new URL("dbos-crash.ts", import.meta.url));
  const child = spawn(process.execPath, [script, database.url, runId], {
    env: { ...process.env, CRASH: "1" },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const [, signal] = (await once(child, "exit")) as [number | null, string | null];
  expect(signal).toBe("SIGKILL");
};

let app: Awaited<ReturnType<typeof startDbos>>;
beforeAll(async () => {
  await crash("crashed");
  await crash("crashed-early");
  expect(await types("crashed")).toEqual(["run.created"]);
  // Leaves the state of a crash after our commit but before DBOS noted that the step finished.
  const removed = await database.pool.query(
    "delete from dbos.operation_outputs where workflow_uuid = 'crashed-early'",
  );
  expect(removed.rowCount).toBe(1);
  app = await startDbos(database.url);
}, 60_000);
afterAll(() => DBOS.shutdown());

it.each(["crashed", "crashed-early"])(
  "records each event once when a workflow resumes (%s)",
  async (runId) => {
    await DBOS.retrieveWorkflow(runId).getResult();
    expect(await types(runId)).toEqual(["run.created", "budget.warned"]);
  },
);

it("rolls back our rows with a failed DBOS transaction", async () => {
  await app.write("failing", "run.created");
  const { failingWrite } = app;
  await expect(failingWrite("failing")).rejects.toThrow("fails after writing");
  expect(await types("failing")).toEqual(["run.created"]);
  const run = await database.pool.query("select last_seq from run where id = 'failing'");
  expect(run.rows).toEqual([{ last_seq: 1 }]);
});

it("rolls back writes that were still going when another one failed", async () => {
  await app.write("overlapping", "run.created");
  await expect(app.overlappingWrites("overlapping")).rejects.toThrow("Cannot apply run.sent_back");
  await app.write("overlapping", "budget.warned");
  expect(await types("overlapping")).toEqual(["run.created", "budget.warned"]);
});

it("numbers events from parallel DBOS transactions with no gaps", async () => {
  await app.write("parallel", "run.created");
  await Promise.all(Array.from({ length: 30 }, () => app.write("parallel", "budget.warned")));
  const events = await readRunEvents(database.pool, "parallel");
  expect(events.map((event) => event.seq)).toEqual(Array.from({ length: 31 }, (_, i) => i + 1));
});
