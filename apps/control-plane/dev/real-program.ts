import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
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
import type { NewRepo, RunSummary } from "@artisan/core";
import { migrate, readUnfinishedWork, type RepoView } from "@artisan/db";
import { ClaudeBriefWriter, type Credential, type EgressProxyOptions } from "@artisan/sandbox";
import { Pool } from "pg";

import { searchForKeys, type KeySearch } from "./key-search.ts";
import { realParts } from "./real-parts.ts";
import { report, saveResult } from "./run-results.ts";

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
/** In these, nothing happens to a run until a person does something. */
const isAtRest = ({ status }: RunSummary) =>
  ["paused", "stopped", "pull_request_open"].includes(status);

/**
 * Starts the control plane and its API with everything real: Claude, Docker and GitHub. Goes on with
 * the runs that were under way. It also gathers evidence: a recording of each run, and whether a
 * real key is anywhere in the sandbox of an agent at work.
 */
export async function startReal(options: RealOptions): Promise<RealProgram> {
  const { databaseUrl, credential, outside, model, image, copies, results, url, say } = options;
  await Promise.all([copies, results].map((folder) => mkdir(folder, { recursive: true })));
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

  const searches = new Map<string, (KeySearch & { attemptId: string })[]>();
  /** Looks through the sandbox of each agent once, after Claude has answered it with the real key. */
  const searchSandboxes = async (runId: string) => {
    for (const { id, sandbox, taskId } of (await readUnfinishedWork(pool, runId)).attempts) {
      const done = searches.get(runId) ?? [];
      const isDone = done.some(({ attemptId, isComplete }) => attemptId === id && isComplete);
      if (!sandbox || taskId === null || isDone) continue;
      const { rowCount } = await pool.query(
        `select 1 from model_request
         where run_id = $1 and attempt_id = $2 and ended_at is not null limit 1`,
        [runId, id],
      );
      if (rowCount === 0) continue;
      const search = { attemptId: id, ...(await searchForKeys(sandbox.id)) };
      searches.set(runId, [...done.filter(({ attemptId }) => attemptId !== id), search]);
      await writeFile(
        join(results, `${runId}.keys.json`),
        `${JSON.stringify(searches.get(runId), null, 2)}\n`,
      );
      say(wordsFor(search));
    }
  };

  const closing = new AbortController();
  /** Runs that were last seen at work. One that is at rest when this starts was saved before. */
  const atWork = new Set<string>();
  const look = async () => {
    const { runs } = await plane.listRuns({ limit: 50 });
    for (const run of runs) {
      if (!isAtRest(run)) {
        atWork.add(run.id);
        await searchSandboxes(run.id);
      } else if (atWork.delete(run.id)) {
        const { id: runId, title } = run;
        say(`\n${title}: ${options.web}/runs/${runId}`);
        report(
          await saveResult({ pool, runner, runId, name: runId, title, folder: results }),
          model,
          say,
        );
      }
    }
  };
  const watching = (async () => {
    while (!closing.signal.aborted) {
      // What goes wrong here must not end a run.
      await look().catch((error: unknown) => {
        console.error("Could not gather evidence:", error);
      });
      await delay(options.lookEveryMs ?? 1000, undefined, { signal: closing.signal }).catch(
        () => undefined,
      );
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
      code.close();
      await pool.end();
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

function wordsFor({ attemptId, isComplete, found, megabytes }: KeySearch & { attemptId: string }) {
  const where = `the sandbox of ${attemptId}`;
  if (found.length > 0) return `LOOK: a real key is in ${where}, in: ${found.join(", ")}`;
  return isComplete
    ? `None of the real keys is in ${where}. Searched ${String(megabytes)} MB, while its agent was at work.`
    : `Could not search all of ${where}. It may have ended meanwhile.`;
}
