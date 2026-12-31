import { DBOS } from "@dbos-inc/dbos-sdk";
import { NodePostgresDataSource } from "@dbos-inc/node-pg-datasource";

import { recordRunEvent } from "@artisan/db";

import { examples } from "../../core/test/examples.ts";

/** A small DBOS app that writes to the log through DBOS's own transaction. */
export async function startDbos(url: string) {
  const source = new NodePostgresDataSource("artisan", { connectionString: url });
  const write = (runId: string, type: "run.created" | "budget.warned") =>
    source.runTransaction(() => recordRunEvent(source.client, { ...examples[type], runId }), {
      name: type,
    });

  /** Dies between its two writes when `CRASH` is set, as a server might. */
  const twoWrites = DBOS.registerWorkflow(
    async (runId: string) => {
      await write(runId, "run.created");
      if (process.env["CRASH"]) process.kill(process.pid, "SIGKILL");
      await write(runId, "budget.warned");
    },
    { name: "twoWrites" },
  );
  const failingWrite = DBOS.registerWorkflow(
    (runId: string) =>
      source.runTransaction(
        async () => {
          await recordRunEvent(source.client, { ...examples["budget.warned"], runId });
          throw new Error("fails after writing");
        },
        { name: "failing" },
      ),
    { name: "failingWrite" },
  );

  // A fixed version lets a restarted process pick up the workflow the first one left.
  DBOS.setConfig({
    name: "artisan-test",
    systemDatabaseUrl: url,
    applicationVersion: "test",
    logLevel: "error",
  });
  await DBOS.launch();
  return { twoWrites, failingWrite, write };
}
