// Opens a small real pull request with the GitHub App, so only a person starts it, and no test does.
import { readFile } from "node:fs/promises";

import { GitHubApp } from "@artisan/control-plane";

import { tryPullRequest } from "./try-pull-request.ts";

const USAGE = `usage: pnpm try:github <owner>/<repo>
Set ARTISAN_GITHUB_APP_ID to the app's client ID, and ARTISAN_GITHUB_KEY_FILE to the path of its
.pem file. Keep that file outside of any repo.`;

const [owner, name, ...rest] = (process.argv[2] ?? "").split("/");
const { ARTISAN_GITHUB_APP_ID: id, ARTISAN_GITHUB_KEY_FILE: keyFile } = process.env;
if (!owner || !name || rest.length > 0 || !id || !keyFile) {
  console.error(USAGE);
  process.exitCode = 1;
} else {
  try {
    const app = new GitHubApp({ id, privateKey: await readFile(keyFile, "utf8") });
    process.exitCode = (await tryPullRequest(app, { owner, name }, console.log)) > 0 ? 1 : 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
