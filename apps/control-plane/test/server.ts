// Run as its own process by restart.test.ts, which kills it part way through.
import { startControlPlane } from "@artisan/control-plane";

import { connectWorld } from "./remote.ts";
import { SETUP, TIMING } from "./setup.ts";

const [databaseUrl, version, approve, pause, stopGraceMs] = process.argv.slice(2);
if (!databaseUrl || !version) throw new Error("usage: server.ts <database url> <version> [run id]");

const world = connectWorld();
const plane = await startControlPlane({
  ...SETUP,
  ...world,
  databaseUrl,
  version,
  timing: { ...TIMING, ...(stopGraceMs && { stopGraceMs: Number(stopGraceMs) }) },
});
if (pause) await plane.pauseRun(`${pause}-pause`, { runId: pause, userId: "erick" });
if (approve) {
  await plane.approveRun(`${approve}-approve`, {
    runId: approve,
    userId: "erick",
    briefVersion: 1,
    limits: { microUsd: 1_000_000, minutes: 60, sandboxes: 8 },
  });
}
