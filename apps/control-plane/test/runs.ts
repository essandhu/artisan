import type { Limits, RunEvent } from "@artisan/core";
import type { ControlPlane } from "@artisan/control-plane";
import { DEFAULT_LIMITS } from "@artisan/control-plane";
import { readRun, readRunEvents, type RunView } from "@artisan/db";
import type { Pool } from "pg";
import { expect } from "vitest";

const userId = "erick";

/** Short ways to take a run through its life, and to look at it. */
export const useRuns = (pool: Pool, plane: () => ControlPlane) => {
  const status = async (runId: string) => (await readRun(pool, runId)).status;
  const events = (runId: string): Promise<RunEvent[]> => readRunEvents(pool, runId);

  /** What most tests are about: everything after the brief. `drafts.test.ts` looks at drafting. */
  const withoutDraft = async (runId: string) =>
    (await events(runId)).filter(({ attemptId }) => !attemptId?.startsWith("draft-"));

  const until = async (what: string, check: () => Promise<boolean>, waitMs = 15_000) => {
    const deadline = performance.now() + waitMs;
    while (!(await check())) {
      if (performance.now() > deadline) throw new Error(`Timed out waiting until ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  const untilEvent = async (runId: string, type: RunEvent["type"], times = 1) => {
    await until(`${runId} has ${String(times)} ${type}`, async () => {
      return (await withoutDraft(runId)).filter((event) => event.type === type).length >= times;
    });
  };
  const untilStatus = (runId: string, wanted: RunView["status"]) =>
    until(`${runId} is ${wanted}`, async () => (await status(runId)) === wanted);

  const addRepo = (runId: string) =>
    pool.query(
      `insert into repo (id, owner, name, default_branch, check_command)
       values ($1, 'acme', $1, 'main', $2) on conflict do nothing`,
      [runId, `pnpm check ${runId}`],
    );
  /** Creates a run in its own repo, from this text, and waits for nothing. */
  const create = async (runId: string, text: string, limits: Limits = DEFAULT_LIMITS) => {
    await addRepo(runId);
    const inputs = [{ kind: "text" as const, text }];
    await plane().createRun({ runId, userId, repoId: runId, inputs, limits });
  };
  /** Creates a run whose brief is drafted and waits for approval. */
  const draft = async (runId: string, limits?: Limits) => {
    await create(runId, "Add CSV export", limits);
    await untilStatus(runId, "awaiting_approval");
  };
  const approve = (runId: string, limits: Limits = DEFAULT_LIMITS) =>
    plane().approveRun(`${runId}-approve`, { runId, userId, briefVersion: 1, limits });
  const begin = async (runId: string, limits?: Limits) => {
    await draft(runId, limits);
    await approve(runId, limits);
  };

  let calls = 0;
  const key = () => `call-${String(++calls)}`;
  return {
    status,
    events,
    until,
    untilEvent,
    untilStatus,
    create,
    draft,
    approve,
    begin,
    pause: (runId: string) => plane().pauseRun(key(), { runId, userId }),
    stop: (runId: string) => plane().stopRun(key(), { runId, userId }),
    resume: (runId: string, to?: "running" | "checking") =>
      plane().resumeRun(key(), { runId, userId, ...(to && { to }) }),
    steer: (runId: string, messageId: string) =>
      plane().steerRun({ runId, userId, messageId, text: `Text of ${messageId}` }),
    limit: (runId: string, limits: Limits) =>
      plane().changeLimits(key(), { runId, userId, limits }),
    limitMonth: (microUsd: number) => plane().changeMonthLimit(key(), { userId, microUsd }),

    async types(runId: string) {
      return (await withoutDraft(runId)).map((event) => event.type);
    },
    async find<T extends RunEvent["type"]>(runId: string, type: T) {
      return (await withoutDraft(runId)).filter(
        (event): event is Extract<RunEvent, { type: T }> => event.type === type,
      );
    },
    /** The run is done: its checks passed and its pull request is open. */
    untilOpen: (runId: string) => untilStatus(runId, "pull_request_open"),
    /** Checks that nothing was left open, then returns why the run paused. */
    async whyPaused(runId: string) {
      await untilStatus(runId, "paused");
      const log = await events(runId);
      const count = (type: RunEvent["type"]) => log.filter((event) => event.type === type).length;
      expect(count("attempt.finished")).toBe(count("attempt.started"));
      expect(count("check.finished")).toBe(count("check.started"));
      expect(count("sandbox.ended")).toBe(count("sandbox.created"));
      const last = log.at(-1);
      if (last?.type !== "run.paused") throw new Error(`The last event is ${String(last?.type)}`);
      return last.payload;
    },
  };
};
