import { DBOS } from "@dbos-inc/dbos-sdk";
import { NodePostgresDataSource } from "@dbos-inc/node-pg-datasource";

import { joinTransaction, recordRunEvent, type Transaction } from "@artisan/db";

import { examples } from "../../core/test/examples.ts";

/** A small DBOS app that writes to the log through DBOS's own transaction. */
export async function startDbos(url: string) {
  const source = new NodePostgresDataSource("artisan", { connectionString: url });
  const transact = <T>(name: string, work: (transaction: Transaction) => Promise<T>) =>
    source.runTransaction(() => joinTransaction(source.client, work), { name });
  const write = (runId: string, type: "run.created" | "budget.warned") =>
    transact(type, (tx) => recordRunEvent(tx, { ...examples[type], runId }));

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
      transact("failing", async (tx) => {
        await recordRunEvent(tx, { ...examples["budget.warned"], runId });
        throw new Error("fails after writing");
      }),
    { name: "failingWrite" },
  );

  /** One write is refused while the other is still going and then starts a third. */
  const overlappingWrites = (runId: string) =>
    transact("overlapping", (tx) => {
      const warn = () => recordRunEvent(tx, { ...examples["budget.warned"], runId });
      return Promise.all([
        recordRunEvent(tx, { ...examples["run.sent_back"], runId }),
        warn().then(warn),
      ]);
    });

  // A fixed version lets a restarted process pick up the workflow the first one left.
  DBOS.setConfig({
    name: "artisan-test",
    systemDatabaseUrl: url,
    applicationVersion: "test",
    logLevel: "error",
  });
  await DBOS.launch();
  return { twoWrites, failingWrite, overlappingWrites, write };
}
