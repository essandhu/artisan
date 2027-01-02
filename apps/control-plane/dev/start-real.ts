// Starts the control plane with real agents, which spend real money and open real pull requests. So
// only a person starts it, and no test does.
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { parseArgs, promisify } from "node:util";

import { DEFAULT_API_PORT } from "@artisan/core";
import { databaseUrl } from "@artisan/db";
import { anthropicFrom } from "@artisan/sandbox";

import { ownDatabase } from "./own-database.ts";
import { startReal } from "./real-program.ts";

const IMAGE = "artisan-agent";
const REGISTRY = "registry.npmjs.org";
/** What was agreed for the runs of task 15 that this program does. */
const MONTH = 2_000_000;
const REPO = {
  ...{ owner: "essandhu", name: "artisan-sample-app" },
  settings: {
    defaultBranch: "main",
    checkCommand: "pnpm install --frozen-lockfile && pnpm check",
    preview: {
      // The agent installs what the app depends on, and two installs at once could break each other.
      command:
        "until [ -e node_modules/.modules.yaml ]; do sleep 1; done; exec node_modules/.bin/vite --host 127.0.0.1 --port 5173 --strictPort",
      port: 5173,
    },
    allowedHosts: [REGISTRY],
    lookups: { sites: [], isWholeWeb: false, perAttempt: 0 },
  },
};

const { values } = parseArgs({
  options: {
    model: { type: "string", default: "claude-sonnet-5-6" },
    web: { type: "string", default: "http://localhost:3000" },
    port: { type: "string", default: process.env["ARTISAN_API_PORT"] || String(DEFAULT_API_PORT) },
  },
});

try {
  const { ARTISAN_GITHUB_APP_ID: id, ARTISAN_GITHUB_KEY_FILE: keyFile } = process.env;
  if (!id || !keyFile) {
    throw new Error(
      "Set ARTISAN_GITHUB_APP_ID to the GitHub App's client ID, and ARTISAN_GITHUB_KEY_FILE to the path of its .pem file. Keep that file outside of any repo.",
    );
  }
  await promisify(execFile)("docker", ["image", "inspect", IMAGE]).catch(() => {
    throw new Error("Start Docker, and build the agent's image first with: pnpm agent:image");
  });
  const credential = anthropicFrom(process.env);
  // Asks for a token now, so that a missing sign-in is said before anything starts.
  if (typeof credential.value === "function") await credential.value();
  console.log(credential.scheme ? "Using the sign-in with the ant CLI." : "Using an API key.");

  const program = await startReal({
    ...{ credential, model: values.model, image: IMAGE, repo: REPO, monthMicroUsd: MONTH },
    databaseUrl: await ownDatabase(databaseUrl(), "real"),
    github: { id, privateKey: await readFile(keyFile, "utf8") },
    ...{ checkHosts: [REGISTRY], copies: ".artisan/repos", results: "trial-results" },
    ...{ port: Number(values.port), web: values.web, say: console.log },
  });
  const { limitMicroUsd, spentMicroUsd } = await program.plane.readMonth();
  const [spent, limit] = [spentMicroUsd, limitMicroUsd].map((n) => (n / 1_000_000).toFixed(2));
  console.log(
    `Agents use ${values.model}. This month's runs have cost $${String(spent)} of at most $${String(limit)}.`,
  );
  console.log(
    `Start a run at ${values.web}, with pnpm dev in another terminal. Ctrl+C stops this.`,
  );

  let isClosing = false;
  const close = () => {
    // Pressing it again does not wait.
    if (isClosing) process.exit(1);
    isClosing = true;
    void program.close();
  };
  process.on("SIGINT", close);
  process.on("SIGTERM", close);
  await program.closed;
  process.exit(0);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
