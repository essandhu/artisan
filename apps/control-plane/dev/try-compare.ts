// Has real agents do the same issues with and without web lookup. This spends real money, so only a
// person starts it, and no test does.
import { databaseUrl } from "@artisan/db";

import { checkSetup, IMAGE, readCommit, readIssue, stopOnCtrlC } from "./before-trials.ts";
import { compare, summarize } from "./compare-runs.ts";
import { ownDatabase } from "./own-database.ts";

const MODEL = "claude-haiku-5-5";
const REPO = { owner: "essandhu", name: "artisan-sample-app", defaultBranch: "main" };
const FOLDER = "trial-results/compare";
/** Of things that the app uses, and where strangers cannot publish. */
const SITES = [
  ...["react.dev", "developer.mozilla.org", "tanstack.com", "vite.dev", "vitest.dev"],
  ...["testing-library.com", "typescriptlang.org"],
];
const ISSUES = [3, 5, 6, 9];
/** What was agreed for task 15. Only a lookup can pass it. */
const TOTAL = 2_000_000;
const LIMIT = 400_000;

const signal = stopOnCtrlC();
try {
  const comparison = await compare({
    ...{ credential: await checkSetup(), model: MODEL, image: IMAGE, folder: FOLDER },
    ...{ lookupSites: SITES, limitMicroUsd: LIMIT, totalMicroUsd: TOTAL },
    databaseUrl: await ownDatabase(databaseUrl(), "compare"),
    repo: {
      ...REPO,
      checkCommand: "pnpm install --frozen-lockfile && pnpm check",
      allowedHosts: ["registry.npmjs.org"],
    },
    readStart: async () => ({
      commit: await readCommit(REPO),
      issues: await Promise.all(
        ISSUES.map(async (number) => ({ number, ...(await readIssue(REPO, number)) })),
      ),
    }),
    say: console.log,
    signal,
  });
  for (const line of summarize(comparison)) console.log(line);
  console.log(`\nThe changes and recordings are in ${FOLDER}, and all numbers in comparison.json.`);
  const left = comparison.runs.filter(({ result }) => !result).length;
  if (left > 0) {
    console.log(`${String(left)} runs are not done. What stopped them is said above.`);
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
