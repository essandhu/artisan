// Sends a real agent to work on the sample app. This spends real money, so only a person starts it,
// and no test does.
import { parseArgs } from "node:util";

import { databaseUrl } from "@artisan/db";

import { checkSetup, IMAGE, readIssue, stopOnCtrlC } from "./before-trials.ts";
import { ownDatabase } from "./own-database.ts";
import { tryAgent, type Trial } from "./try-agent-runs.ts";

const MODEL = "claude-haiku-5-5";
const REPO = { owner: "essandhu", name: "artisan-sample-app", defaultBranch: "main" };
const FOLDER = "trial-results";
/** What was agreed for all trials together, however long they take. */
const TOTAL = 1_000_000;
/**
 * The planted bug, and then a larger task with too little time. That one took two minutes and cost
 * $0.02, and no run may have a lower limit than $0.05 or a minute.
 */
const TRIALS = [
  { name: "fix", issue: 1, limitMicroUsd: 400_000 },
  { name: "limit", issue: 4, limitMicroUsd: 50_000, minutes: 1 },
];

const { values } = parseArgs({ options: { only: { type: "string" } } });
const signal = stopOnCtrlC();

try {
  const chosen = TRIALS.filter(({ name }) => values.only === undefined || name === values.only);
  if (chosen.length === 0) throw new Error("usage: pnpm try:agent [--only fix|limit]");
  const credential = await checkSetup();
  const trials = await Promise.all(
    chosen.map(async ({ issue, ...trial }): Promise<Trial> => ({
      ...trial,
      issue: await readIssue(REPO, issue),
    })),
  );
  const results = await tryAgent(trials, {
    ...{ credential, folder: FOLDER, model: MODEL, image: IMAGE, totalMicroUsd: TOTAL },
    databaseUrl: await ownDatabase(databaseUrl(), "trial"),
    repo: {
      ...REPO,
      checkCommand: "pnpm install --frozen-lockfile && pnpm check",
      allowedHosts: ["registry.npmjs.org"],
    },
    say: console.log,
    signal,
  });
  const spent = results.flatMap(({ attempts }) => attempts.map(({ microUsd }) => microUsd));
  const total = spent.reduce((sum, microUsd) => sum + microUsd, 0);
  console.log(`\nSpent $${(total / 1_000_000).toFixed(4)} in all. The results are in ${FOLDER}.`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
