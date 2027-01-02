import { mkdir } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

import {
  GitHubApp,
  GitHubIntegrator,
  GitHubIssues,
  startApi,
  startControlPlane,
  type ControlPlane,
  type GitHubAppOptions,
} from "@artisan/control-plane";
import type { NewRepo } from "@artisan/core";
import { migrate, type RepoView } from "@artisan/db";
import { ClaudeBriefWriter, type Credential, type EgressProxyOptions } from "@artisan/sandbox";
import { Client, Pool } from "pg";

import { Evidence } from "./evidence.ts";
import { realParts } from "./real-parts.ts";

export interface RealOptions {
  databaseUrl: string;
  credential: Credential;
  github: GitHubAppOptions;
  /** Of the agents. */
  model: string;
  image: string;
  /** Added the first time. What a person has changed since stays. */
  repo: NewRepo;
  /** What all runs in a month may cost, until a person changes it. */
  monthMicroUsd: number;
  /** What checks may reach. They need the package registry to install what the repo depends on. */
  checkHosts: string[];
  /** Where the harness keeps its copies of repos, which have to outlast a restart. */
  copies: string;
  /** Where recordings are written, and what was found in sandboxes. */
  results: string;
  port: number;
  /** Where the web app is. */
  web: string;
  say: (line: string) => void;
  /** Tests change these. */
  outside?: EgressProxyOptions["outside"];
  url?: (repo: RepoView) => string;
  lookEveryMs?: number;
}

export interface RealProgram {
  /** Where the API is. */
  url: string;
  plane: ControlPlane;
  close(): Promise<void>;
}

const userId = "you";

/**
 * Starts the control plane and its API with everything real: Claude, Docker and GitHub. Goes on with
 * the runs that were under way. It also gathers evidence: a recording of each run, and whether a
 * real key is anywhere in the sandbox of an agent at work.
 */
export async function startReal(options: RealOptions): Promise<RealProgram> {
  const { databaseUrl, credential, outside, model, image, copies, results, url, say } = options;
  await Promise.all([copies, results].map((folder) => mkdir(folder, { recursive: true })));
  const only = await beTheOnlyOne(databaseUrl);
  const pool = new Pool({ connectionString: databaseUrl });
  // One that breaks is replaced, and must not end the program.
  pool.on("error", ({ message }) => {
    console.error("Lost an idle database connection:", message);
  });
  await migrate(pool);

  const app = new GitHubApp(options.github);
  const address = url && { url };
  const { runner, code, ...parts } = realParts({
    ...{ pool, credential, image, ...(outside && { outside }) },
    code: {
      ...{ folder: copies, ...address },
      token: (repo) => app.token(repo, "read"),
      forgetToken: (repo) => {
        app.forgetToken(repo, "read");
      },
      size: (repo) => app.sizeOf(repo),
    },
  });
  const plane = await startControlPlane({
    ...{ databaseUrl, model, runner, code, ...parts },
    integrator: new GitHubIntegrator({ app, code, database: pool, ...address }),
    briefWriter: new ClaudeBriefWriter({ credential, ...(outside && { outside }) }),
    issues: new GitHubIssues(app),
    checkNetwork: { allowedHosts: options.checkHosts },
  });
  await setUp(plane, options);
  const api = await startApi({ plane, userId, port: options.port, origins: [options.web] });

  const evidence = new Evidence({
    ...{ pool, runner, folder: results, model, web: options.web, say },
  });
  // What goes wrong here must not end a run.
  const look = (signal?: AbortSignal) =>
    evidence.look(signal).catch((error: unknown) => {
      console.error("Could not gather evidence:", error);
    });
  const closing = new AbortController();
  const { signal } = closing;
  const watching = (async () => {
    while (!signal.aborted) {
      await look(signal);
      await delay(options.lookEveryMs ?? 1000, undefined, { signal }).catch(() => undefined);
    }
  })();

  return {
    url: api.url,
    plane,
    async close() {
      closing.abort();
      await watching;
      await api.close();
      await plane.shutdown();
      // A run may have come to rest meanwhile, and its recording is only in memory.
      await look(signal);
      code.close();
      await pool.end();
      await only.end();
    },
  };
}

/** Does nothing when it was done before, so what a person has changed since stays. */
export async function setUp(
  plane: ControlPlane,
  { repo, monthMicroUsd }: Pick<RealOptions, "repo" | "monthMicroUsd">,
): Promise<void> {
  // With a fixed key, this happens only once.
  await plane.changeMonthLimit("first-start", { userId, microUsd: monthMicroUsd });
  const repos = await plane.listRepos();
  if (repos.some(({ owner, name }) => owner === repo.owner && name === repo.name)) return;
  await plane.addRepo("first-start", repo);
}

/**
 * Two programs on one database would do each step of a run twice, so this is for only one at a
 * time. Postgres lets go of it when the connection ends, also after a crash.
 */
async function beTheOnlyOne(databaseUrl: string): Promise<Client> {
  const client = new Client({ connectionString: databaseUrl });
  client.on("error", ({ message }) => {
    console.error("Lost the connection that keeps a second program out:", message);
  });
  await client.connect();
  const { rows } = await client.query<{ isOurs: boolean }>(
    `select pg_try_advisory_lock(hashtext('artisan real program')) as "isOurs"`,
  );
  if (rows[0]?.isOurs) return client;
  await client.end();
  throw new Error("This program is already running on this database. Stop that one first.");
}
