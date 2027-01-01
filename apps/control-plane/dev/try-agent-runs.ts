import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import {
  GitCode,
  RunLookups,
  RunTranscripts,
  startControlPlane,
  type ControlPlane,
} from "@artisan/control-plane";
import type { Integrator, TokenCounts } from "@artisan/core";
import {
  inTransaction,
  migrate,
  modelLedger,
  readRun,
  readRunEvents,
  recordRunEvent,
  type RepoView,
} from "@artisan/db";
import { ClaudeAgentRunner, findPrivate, RecordingRunner } from "@artisan/runner";
import {
  ClaudeWebReader,
  DockerSandboxProvider,
  EgressProxy,
  type Credential,
  type EgressProxyOptions,
} from "@artisan/sandbox";
import { Pool } from "pg";

import { git } from "../src/code/git.ts";
import { hash } from "../src/code/repo-copies.ts";
import { noIssues, PlainBriefWriter } from "./plain-brief-writer.ts";

export interface Trial {
  /** Names its files. */
  name: string;
  /** What the agent is asked for. */
  issue: { title: string; text: string };
  limitMicroUsd: number;
  minutes?: number;
}

export interface TrialOptions {
  databaseUrl: string;
  repo: Omit<RepoView, "id"> & {
    checkCommand: string;
    allowedHosts: string[];
    /** Sites where a reader may look up what the agent asks. Without any, it cannot ask. */
    lookupSites?: string[];
  };
  /** Where to download the repo. Tests change this. */
  url?: string;
  credential: Credential;
  outside?: EgressProxyOptions["outside"];
  model: string;
  image: string;
  /** What all trials that this database has ever seen may cost together. */
  totalMicroUsd: number;
  /** Where recordings and changes are written. */
  folder: string;
  say: (line: string) => void;
  /** Aborted to stop what is under way. */
  signal?: AbortSignal;
}

export interface TrialResult {
  name: string;
  status: string;
  /** Why the run paused, if it did. */
  why?: string;
  attempts: {
    outcome: string;
    requests: number;
    microUsd: number;
    tokens: TokenCounts;
  }[];
  /** What may be private in the recording, if there is one. */
  private: string[] | null;
}

const userId = "you";
const REPO_ID = "trial";
/** From "Models and cost" in docs/design.md, for a task of 40 steps with Claude Haiku 5.5. */
const ESTIMATE = { microUsd: 50_000, steps: 40 };
const dollars = (microUsd: number) => `$${(microUsd / 1_000_000).toFixed(4)}`;

/**
 * Sends real agents to work on a repo, one run after the other, in Docker sandboxes that reach the
 * model through the egress proxy. Opens no pull request: it writes the changes to a file instead.
 */
export async function tryAgent(trials: Trial[], options: TrialOptions): Promise<TrialResult[]> {
  const { databaseUrl, repo, url, credential, outside, model, image, folder, say, signal } =
    options;
  await mkdir(folder, { recursive: true });
  const pool = new Pool({ connectionString: databaseUrl });
  const copies = await mkdtemp(join(tmpdir(), "artisan-trial-"));
  let current = "";
  const integrator: Integrator = {
    async push({ commit, firstCommit }) {
      const copy = join(copies, hash(REPO_ID), "repo.git");
      const diff = await git(copy, ["diff", "--no-ext-diff", `${firstCommit}^`, commit]);
      await writeFile(join(folder, `${current}.diff`), diff);
    },
    openPullRequest: () => Promise.resolve({ number: 1, url: "https://example.com/pull/1" }),
  };
  const ledger = modelLedger(pool);
  const reader = new ClaudeWebReader({ credential, ...(outside && { outside }) });
  const sandboxes = new DockerSandboxProvider(
    new EgressProxy({
      credentials: { model: credential },
      ledger,
      lookups: new RunLookups({ database: pool, ledger, reader }),
      ...(outside && { outside }),
    }),
  );
  const code = new GitCode({
    ...{ sandboxes, database: pool, folder: copies },
    ...(url !== undefined && { url: () => url }),
  });
  const runner = new RecordingRunner(
    new ClaudeAgentRunner({ sandboxes, transcripts: new RunTranscripts(pool) }),
  );
  try {
    await migrate(pool);
    await pool.query(
      `insert into repo (id, owner, name, default_branch, check_command, allowed_hosts,
         lookup_sites)
       values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (id) do update set check_command = $5, allowed_hosts = $6, lookup_sites = $7`,
      [
        ...[REPO_ID, repo.owner, repo.name, repo.defaultBranch],
        ...[repo.checkCommand, repo.allowedHosts, repo.lookupSites ?? []],
      ],
    );
    const total = await leftInAll(pool, options.totalMicroUsd);
    const leftovers = await stopLeftovers(pool);
    const plane = await startControlPlane({
      ...{ databaseUrl, runner, sandboxes, code, integrator, model },
      // The issue is the brief, so that only the agent is tried here.
      briefWriter: new PlainBriefWriter(),
      issues: noIssues,
      sandbox: {
        source: { kind: "image", name: image },
        resources: { cpus: 2, memoryGb: 4 },
      },
      agentNetwork: {
        allowedHosts: [],
        injectedCredentials: [{ name: "model", host: "api.anthropic.com" }],
        canLookUp: true,
      },
      checkNetwork: { allowedHosts: repo.allowedHosts },
    });
    try {
      await plane.changeMonthLimit(randomUUID(), { userId, microUsd: total });
      for (const runId of leftovers) {
        say("\nStopping a run that was not finished last time.");
        await follow(pool, runId, say, () => Promise.resolve());
      }
      const results: TrialResult[] = [];
      for (const { name, issue, limitMicroUsd, minutes = 30 } of trials) {
        if (signal?.aborted) break;
        current = name;
        const runId = randomUUID();
        say(`\n${name}: ${issue.title} (at most ${dollars(limitMicroUsd)})`);
        const limits = { microUsd: limitMicroUsd, minutes, sandboxes: 8 };
        const inputs = [{ kind: "text" as const, text: `${issue.title}\n\n${issue.text}` }];
        await plane.createRun({ runId, userId, repoId: REPO_ID, inputs, limits });
        const briefVersion = await untilDrafted(plane, pool, runId);
        await plane.approveRun(`${runId}/approve`, { runId, userId, briefVersion, limits });
        await follow(pool, runId, say, async () => {
          if (signal?.aborted) await plane.stopRun(`${runId}/stop`, { runId, userId });
        });

        const events = await readRunEvents(pool, runId);
        // There is none if no agent ever started, and why the run paused says more then.
        const recording = runner.recordingOf(issue.title, events);
        if (recording) {
          await writeFile(join(folder, `${name}.json`), `${JSON.stringify(recording, null, 2)}\n`);
        }
        const paused = events.findLast((event) => event.type === "run.paused");
        const result: TrialResult = {
          name,
          status: (await readRun(pool, runId)).status,
          ...(paused && { why: `${paused.payload.reason}: ${paused.payload.explanation}` }),
          attempts: await readCosts(pool, runId),
          private: recording ? findPrivate(recording, [userInfo().username, homedir()]) : null,
        };
        report(result, say);
        results.push(result);
      }
      return results;
    } finally {
      await plane.shutdown();
    }
  } finally {
    code.close();
    await pool.end();
    await rm(copies, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** The control plane limits only a calendar month, so this takes off what earlier ones cost. */
async function leftInAll(pool: Pool, totalMicroUsd: number): Promise<number> {
  const { rows } = await pool.query<{ spent: number }>(
    `select coalesce(sum(coalesce(micro_usd, max_micro_usd)), 0)::float8 as spent
     from model_request request
     join attempt on attempt.run_id = request.run_id and attempt.id = request.attempt_id
     where attempt.started_at < date_trunc('month', clock_timestamp(), 'UTC')`,
  );
  const left = totalMicroUsd - (rows[0]?.spent ?? 0);
  if (left <= 0) throw new Error(`All trials together have cost ${dollars(totalMicroUsd)} by now.`);
  return left;
}

/**
 * The control plane goes on with unfinished runs as soon as it starts, and nobody asked for that
 * here. So this asks for them to stop before it does, and returns those that still have to end.
 */
function stopLeftovers(pool: Pool): Promise<string[]> {
  return inTransaction(pool, async (tx) => {
    const { rows } = await tx.query<{ id: string; status: string; requested: string | null }>(
      "select id, status, requested from run where status in ('awaiting_approval', 'running', 'checking')",
    );
    for (const { id, status, requested } of rows) {
      if (requested === "stop") continue;
      await recordRunEvent(tx, {
        type: status === "awaiting_approval" ? "run.stopped" : "run.stop_requested",
        ...{ version: 1, runId: id, actor: { kind: "user", id: userId }, payload: {} },
      });
    }
    return rows.filter(({ status }) => status !== "awaiting_approval").map(({ id }) => id);
  });
}

/** Waits for the brief, and returns its version. */
async function untilDrafted(plane: ControlPlane, pool: Pool, runId: string): Promise<number> {
  while ((await readRun(pool, runId)).status === "drafting") await delay(50);
  return (await plane.readBrief(runId)).version;
}

/** Says what happens in a run until it ends or waits for a person. */
async function follow(
  pool: Pool,
  runId: string,
  say: (line: string) => void,
  check: () => Promise<void>,
): Promise<void> {
  let seq = 0;
  for (;;) {
    const { status } = await readRun(pool, runId);
    for (const event of (await readRunEvents(pool, runId)).slice(seq)) {
      ({ seq } = event);
      if (event.type === "agent.action_started") {
        say(`  ${event.payload.summary.split("\n")[0] ?? ""}`);
      } else if (event.type === "file.changed") {
        say(`  ${event.payload.change}: ${event.payload.path}`);
      } else if (event.type === "check.finished") {
        say(`  The harness's own check: ${event.payload.result}`);
      }
    }
    if (["pull_request_open", "paused", "stopped"].includes(status)) return;
    await check();
    await delay(200);
  }
}

async function readCosts(pool: Pool, runId: string): Promise<TrialResult["attempts"]> {
  const { rows } = await pool.query<TrialResult["attempts"][number]>(
    `select attempt.outcome, count(request.id)::int as requests,
       coalesce(sum(coalesce(micro_usd, max_micro_usd)), 0)::float8 as "microUsd",
       json_build_object(
         'input', coalesce(sum((request.tokens->>'input')::int), 0),
         'output', coalesce(sum((request.tokens->>'output')::int), 0),
         'cacheRead', coalesce(sum((request.tokens->>'cacheRead')::int), 0),
         'cacheWrite', coalesce(sum((request.tokens->>'cacheWrite')::int), 0)) as tokens
     from attempt
     left join model_request request
       on request.run_id = attempt.run_id and request.attempt_id = attempt.id
     where attempt.run_id = $1 and attempt.task_id is not null
     group by attempt.id, attempt.outcome, attempt.started_at order by attempt.started_at`,
    [runId],
  );
  return rows;
}

function report(
  { name, status, why, attempts, private: found }: TrialResult,
  say: (line: string) => void,
): void {
  say(`  Ended as ${status}${why === undefined ? "" : ` (${why})`}`);
  for (const { outcome, requests, microUsd, tokens } of attempts) {
    const estimate = (ESTIMATE.microUsd * requests) / ESTIMATE.steps;
    say(
      `  Agent: ${outcome}, ${dollars(microUsd)} for ${String(requests)} requests. ` +
        `The design's estimate for as many is ${dollars(estimate)}.`,
    );
    const counts = Object.entries(tokens).map(([kind, count]) => `${kind} ${String(count)}`);
    say(`  Tokens: ${counts.join(", ")}`);
  }
  if (!found) return;
  const isClean = found.length === 0;
  say(isClean ? `  Nothing private was found in ${name}.json.` : `  LOOK at ${name}.json first:`);
  for (const what of found) say(`    It has ${what}`);
}
