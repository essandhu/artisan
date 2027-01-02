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
import type { NewRepo, SandboxProvider, SandboxRef } from "@artisan/core";
import { migrate, type RepoView } from "@artisan/db";
import {
  ClaudeBriefWriter,
  secretOf,
  type Credential,
  type DockerSandboxProvider,
  type EgressProxyOptions,
} from "@artisan/sandbox";
import { Pool } from "pg";

import { Evidence } from "./evidence.ts";
import { beTheOnlyOne } from "./only-one.ts";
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
  /** Settles once it is closed. It closes itself if another program takes over the database. */
  closed: Promise<void>;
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
  const taken = Promise.withResolvers<undefined>();
  const only = await beTheOnlyOne(databaseUrl, () => {
    taken.resolve(undefined);
  });
  const pool = new Pool({ connectionString: databaseUrl });
  // One that breaks is replaced, and must not end the program.
  pool.on("error", ({ message }) => {
    console.error("Lost an idle database connection:", message);
  });
  await migrate(pool);
  // Before anything goes on, so that every search knows it. The others are held when they are made.
  await secretOf(credential);
  const since = new Date();

  const app = new GitHubApp(options.github);
  const address = url && { url };
  const { runner, code, sandboxes, ...parts } = realParts({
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
  const evidence = new Evidence({
    ...{ pool, runner, folder: results, model, web: options.web, since, say },
  });
  const closing = new AbortController();
  const { signal } = closing;
  const plane = await startControlPlane({
    ...{ databaseUrl, model, runner, code, ...parts },
    sandboxes: endingAfter(sandboxes, ({ id }) => evidence.finishSearch(id, signal)),
    integrator: new GitHubIntegrator({ app, code, database: pool, ...address }),
    briefWriter: new ClaudeBriefWriter({ credential, ...(outside && { outside }) }),
    issues: new GitHubIssues(app),
    checkNetwork: { allowedHosts: options.checkHosts },
  });
  await setUp(plane, options);
  const api = await startApi({ plane, userId, port: options.port, origins: [options.web] });

  // What goes wrong here must not end a run.
  const look = (signal?: AbortSignal) =>
    evidence.look(signal).catch((error: unknown) => {
      console.error("Could not gather evidence:", error);
    });
  const watching = (async () => {
    while (!signal.aborted) {
      await look(signal);
      await delay(options.lookEveryMs ?? 1000, undefined, { signal }).catch(() => undefined);
    }
  })();

  const shutDown = async () => {
    closing.abort();
    await watching;
    await api.close();
    await plane.shutdown();
    // A run may have come to rest meanwhile, and its recording is only in memory.
    await look(signal);
    code.close();
    await pool.end();
    await only.end();
  };
  const closed = Promise.withResolvers<undefined>();
  const close = () => {
    if (!signal.aborted) {
      shutDown().then(() => {
        closed.resolve(undefined);
      }, closed.reject);
    }
    return closed.promise;
  };
  void taken.promise.then(() => {
    console.error("Another program has taken over this database, so this one stops.");
    void close();
  });
  return { url: api.url, plane, close, closed: closed.promise };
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
 * The same sandboxes, but each ends only after `work`. Until then it is cut off, because an agent
 * that did not stop when it was told to could go on spending.
 */
export function endingAfter(
  sandboxes: DockerSandboxProvider,
  work: (ref: SandboxRef) => Promise<void>,
): SandboxProvider {
  return new Proxy(sandboxes, {
    get(target, name: keyof SandboxProvider) {
      if (name === "destroy") {
        return async (ref: SandboxRef) => {
          target.cutOff(ref);
          await work(ref);
          await target.destroy(ref);
        };
      }
      return (target[name] as (...given: unknown[]) => unknown).bind(target);
    },
  });
}
