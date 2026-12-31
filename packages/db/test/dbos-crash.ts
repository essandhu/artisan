// Run as its own process by dbos.test.ts, because it kills itself part way through.
import { DBOS } from "@dbos-inc/dbos-sdk";

import { startDbos } from "./dbos-app.ts";

const [url, runId] = process.argv.slice(2);
if (!url || !runId) throw new Error("usage: dbos-crash.ts <database url> <run id>");

const { twoWrites } = await startDbos(url);
await (await DBOS.startWorkflow(twoWrites, { workflowID: runId })(runId)).getResult();
