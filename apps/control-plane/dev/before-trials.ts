import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { anthropicFrom, type Credential } from "@artisan/sandbox";
import { z } from "zod";

/** The image that `pnpm agent:image` builds. */
export const IMAGE = "artisan-agent";

/** Makes sure that what every program with real agents needs is there, and says what is missing. */
export async function checkSetup(): Promise<Credential> {
  await promisify(execFile)("docker", ["image", "inspect", IMAGE]).catch(() => {
    throw new Error("Start Docker, and build the agent's image first with: pnpm agent:image");
  });
  const credential = anthropicFrom(process.env);
  // Asks for a token now, so that a missing sign-in is said before anything starts.
  if (typeof credential.value === "function") await credential.value();
  console.log(credential.scheme ? "Using the sign-in with the ant CLI." : "Using an API key.");
  return credential;
}

/** Aborted by Ctrl+C. Pressing it again does not wait. */
export function stopOnCtrlC(): AbortSignal {
  const stop = new AbortController();
  process.on("SIGINT", () => {
    if (stop.signal.aborted) process.exit(1);
    console.log("\nStopping. Press Ctrl+C again to leave at once.");
    stop.abort();
  });
  return stop.signal;
}

interface PublicRepo {
  owner: string;
  name: string;
  defaultBranch: string;
}

/** Reads an issue of a public repo. */
export async function readIssue(
  repo: PublicRepo,
  number: number,
): Promise<{ title: string; text: string }> {
  const { title, body } = z
    .object({ title: z.string(), body: z.string().nullable() })
    .parse(await ask(repo, `issues/${String(number)}`));
  return { title, text: body ?? "" };
}

/** The newest commit on its main branch. */
export const readCommit = async (repo: PublicRepo): Promise<string> =>
  z.object({ sha: z.string() }).parse(await ask(repo, `commits/${repo.defaultBranch}`)).sha;

async function ask({ owner, name }: PublicRepo, path: string): Promise<unknown> {
  const url = `https://api.github.com/repos/${owner}/${name}/${path}`;
  const response = await fetch(url, { headers: { accept: "application/vnd.github+json" } });
  if (!response.ok) throw new Error(`GitHub answered ${String(response.status)} for ${url}`);
  return response.json();
}
