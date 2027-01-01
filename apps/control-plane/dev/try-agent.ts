// Sends a real agent to work on the sample app. This spends real money, so only a person starts it,
// and no test does.
import { execFile } from "node:child_process";
import { parseArgs, promisify } from "node:util";

import { databaseUrl } from "@artisan/db";
import { anthropicFrom } from "@artisan/sandbox";
import { z } from "zod";

import { ownDatabase } from "./own-database.ts";
import { tryAgent, type Trial } from "./try-agent-runs.ts";

const MODEL = "claude-haiku-5-5";
const IMAGE = "artisan-agent";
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
const stop = new AbortController();
process.on("SIGINT", () => {
  // Pressing it again does not wait.
  if (stop.signal.aborted) process.exit(1);
  console.log("\nStopping. Press Ctrl+C again to leave at once.");
  stop.abort();
});

try {
  const chosen = TRIALS.filter(({ name }) => values.only === undefined || name === values.only);
  if (chosen.length === 0) throw new Error("usage: pnpm try:agent [--only fix|limit]");
  await promisify(execFile)("docker", ["image", "inspect", IMAGE]).catch(() => {
    throw new Error("Start Docker, and build the agent's image first with: pnpm agent:image");
  });
  const credential = anthropicFrom(process.env);
  // Asks for a token now, so that a missing sign-in is said before anything starts.
  if (typeof credential.value === "function") await credential.value();
  console.log(credential.scheme ? "Using the sign-in with the ant CLI." : "Using an API key.");
  const trials = await Promise.all(
    chosen.map(async ({ issue, ...trial }): Promise<Trial> => ({
      ...trial,
      issue: await readIssue(issue),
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
    signal: stop.signal,
  });
  const spent = results.flatMap(({ attempts }) => attempts.map(({ microUsd }) => microUsd));
  const total = spent.reduce((sum, microUsd) => sum + microUsd, 0);
  console.log(`\nSpent $${(total / 1_000_000).toFixed(4)} in all. The results are in ${FOLDER}.`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}

async function readIssue(number: number): Promise<Trial["issue"]> {
  const { owner, name } = REPO;
  const url = `https://api.github.com/repos/${owner}/${name}/issues/${String(number)}`;
  const response = await fetch(url, { headers: { accept: "application/vnd.github+json" } });
  if (!response.ok) throw new Error(`GitHub answered ${String(response.status)} for ${url}`);
  const { title, body } = z
    .object({ title: z.string(), body: z.string().nullable() })
    .parse(await response.json());
  return { title, text: body ?? "" };
}
