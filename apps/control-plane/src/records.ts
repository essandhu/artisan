import {
  hasSecret,
  LEAST_ATTEMPT,
  MAX_LOOKUP_MS,
  type AttemptFailure,
  type Brief,
  type FileChange,
  type NewRunEvent,
  type PauseReason,
  type PullRequest,
  type SandboxRef,
  type TranscriptRef,
} from "@artisan/core";
import {
  countFailedChecks,
  lockMonth,
  lockRun,
  moneyLeft,
  isBranchPushed,
  readActionStart,
  endLostLookups,
  readAttemptSpending,
  readCheckCommand,
  readDrafts,
  readMonthBudget,
  readRequester,
  readRunBudget,
  readUnfinishedWork,
  readMessagesBefore,
  readWorkToPush,
  readWaitingMessages,
  readWork,
  recordAgentText,
  saveBrief,
  saveWorkedTime,
  recordRunEvent,
  wasWarned,
  type Money,
  type RunBudget,
  type RunView,
  type Transaction,
  type UnfinishedWork,
  type AttemptSpending,
} from "@artisan/db";

import { plainText } from "./problem.ts";
import type { LeftByAgent, SeenEvent } from "./outside.ts";

// Each function here is the body of one short transaction. It locks the run first, so what it
// decides from is still true when it writes. The workflow in run-workflow.ts joins them together.

/** Below this, an attempt could not do anything useful. */
export const LEAST_ATTEMPT_MICRO_USD = LEAST_ATTEMPT.microUsd;
const LEAST_ATTEMPT_MS = LEAST_ATTEMPT.ms;
/** How many times a check may fail before a person is asked, counted since they last stepped in. */
export const MAX_FAILED_CHECKS = 3;

export const system = { kind: "system", id: "workflow" } as const;

interface Pause {
  reason: PauseReason;
  explanation: string;
  neededMicroUsd?: number;
}

type Without<E, K extends PropertyKey> = E extends unknown ? Omit<E, K> : never;

const recorder =
  (tx: Transaction, runId: string) =>
  (event: Without<NewRunEvent, "runId" | "version" | "actor"> & Partial<NewRunEvent>) =>
    recordRunEvent(tx, { actor: system, ...event, runId, version: 1 } as NewRunEvent);

export const dollars = (microUsd: number): string => `$${(microUsd / 1_000_000).toFixed(2)}`;

/** Also counts requests to a model that never ended, because they may have cost that much. */
const usedMicroUsd = (run: Money): number => run.spentMicroUsd + run.heldMicroUsd;

/**
 * Says why no more work may start, if so. Without a month, money is not needed. A draft needs no
 * sandbox.
 */
function whyLimited(run: RunBudget, month?: Money, needsSandbox = true): Pause | undefined {
  if (month && moneyLeft(run) < LEAST_ATTEMPT_MICRO_USD) {
    return {
      reason: "run_limit",
      explanation: `The run has spent ${dollars(usedMicroUsd(run))} of its ${dollars(run.limitMicroUsd)} limit, so nothing more can start. Raise the limit to continue.`,
    };
  }
  if (month && moneyLeft(month) < LEAST_ATTEMPT_MICRO_USD) {
    return {
      reason: "month_limit",
      explanation: `All runs together have spent or reserved this month's ${dollars(month.limitMicroUsd)} limit. Raise the monthly limit to continue.`,
    };
  }
  if (run.limits.minutes * 60_000 - run.workedMs < LEAST_ATTEMPT_MS) {
    return {
      reason: "run_limit",
      explanation: `The run has less than a minute left of its limit of ${String(run.limits.minutes)} minutes. Raise the limit to continue.`,
    };
  }
  if (needsSandbox && run.sandboxes >= run.limits.sandboxes) {
    return {
      reason: "run_limit",
      explanation: `The run has used its limit of ${String(run.limits.sandboxes)} sandboxes. Raise the limit to continue.`,
    };
  }
  return undefined;
}

/** Says which limits had no room for a request. Returns nothing if there is enough by now. */
function whyRefused(run: RunBudget, month: Money, neededMicroUsd: number): Pause | undefined {
  const isRunShort = moneyLeft(run) < neededMicroUsd;
  const isMonthShort = moneyLeft(month) < neededMicroUsd;
  if (!isRunShort && !isMonthShort) return undefined;
  // Rounded so that the amounts never look the same.
  const most = dollars(Math.ceil(neededMicroUsd / 10_000) * 10_000);
  const left = (money: Money) =>
    dollars(Math.floor(Math.max(0, moneyLeft(money)) / 10_000) * 10_000);
  const why = `The agent's next request could cost up to ${most}`;
  const explanation =
    isRunShort && isMonthShort
      ? `${why}. The run's limit has ${left(run)} left and this month's has ${left(month)}. Raise both limits to continue.`
      : isMonthShort
        ? `${why}, and this month's limit has ${left(month)} left. Raise the monthly limit to continue.`
        : `${why}, and the run's limit has ${left(run)} left. Raise the limit to continue.`;
  return { reason: isMonthShort ? "month_limit" : "run_limit", explanation, neededMicroUsd };
}

/** The same for an attempt whose request was refused, if one was. */
async function whyStillRefused(
  tx: Transaction,
  runId: string,
  attemptId: string,
  run: RunBudget,
  month: Money,
): Promise<Pause | undefined> {
  const { refusedMicroUsd } = await readAttemptSpending(tx, runId, attemptId);
  return refusedMicroUsd === null ? undefined : whyRefused(run, month, refusedMicroUsd);
}

/**
 * No real key may enter a sandbox, and the log keeps each command. Running it with the secret taken
 * out would fail for a reason that no agent can fix.
 */
const SECRET_IN_CHECK: Pause = {
  reason: "internal_error",
  explanation:
    "The repo's check command seems to hold a password or key, so it was not run. Take it out of the command, then resume. A harmless test password can go in the repo's own test setup.",
};

async function pause(
  tx: Transaction,
  run: RunView,
  { reason, explanation, neededMicroUsd }: Pause,
  resumeTo = run.status,
) {
  if (resumeTo !== "drafting" && resumeTo !== "running" && resumeTo !== "checking") {
    throw new Error(`Run ${run.id} cannot pause while it is ${resumeTo}`);
  }
  await recorder(
    tx,
    run.id,
  )({
    type: "run.paused",
    payload: {
      ...{ reason, explanation: plainText(explanation, 5000), resumeTo },
      ...(neededMicroUsd !== undefined && { neededMicroUsd }),
      // By now every attempt has ended, so nothing is only reserved.
      usedMicroUsd: usedMicroUsd(await readRunBudget(tx, run.id)),
    },
  });
}

/** Records the pause or stop a person asked for. Everything must have ended before this. */
async function settleRequest(tx: Transaction, run: RunView) {
  const actor = { kind: "user", id: await readRequester(tx, run) } as const;
  if (run.requested === "stop") {
    await recorder(tx, run.id)({ type: "run.stopped", actor, payload: {} });
  } else {
    const { status } = run;
    if (status !== "drafting" && status !== "running" && status !== "checking") return;
    await recorder(
      tx,
      run.id,
    )({
      type: "run.paused",
      actor,
      payload: {
        ...{ reason: "requested", explanation: "Paused on request.", resumeTo: status },
        usedMicroUsd: usedMicroUsd(await readRunBudget(tx, run.id)),
      },
    });
  }
}

export interface StartedAttempt {
  attemptId: string;
  taskId: string;
  branch: string;
  commit?: string;
  microUsd: number;
  minutes: number;
  /** Before its sandbox was made, in milliseconds. */
  startedAt: number;
  /** Messages that no agent has received. They go into this one's instructions. */
  messages: string[];
}

export type NextBuild =
  | { next: "nothing" }
  | { next: "draft" }
  | { next: "check" }
  | { next: "attempt"; attempt: StartedAttempt };

export interface StartedDraft {
  attemptId: string;
  microUsd: number;
}

/**
 * More than a draft should take. It is tried up to five times, and each time the sign-in, the count
 * and the request have a time limit of their own. This is only recorded, and nothing enforces it.
 */
const DRAFT_MINUTES = 30;

/**
 * Reserves the money for drafting the brief. Unlike an agent, a draft is one request whose highest
 * cost is known, so this leaves the rest of the month to other runs.
 */
export async function startDraft(
  tx: Transaction,
  runId: string,
  { model, maxMicroUsd }: { model: string; maxMicroUsd: number },
): Promise<StartedDraft | null> {
  await lockMonth(tx);
  const run = await lockRun(tx, runId);
  if (run.status !== "drafting") return null;
  if (run.requested) {
    await settleRequest(tx, run);
    return null;
  }
  const { count, last } = await readDrafts(tx, runId);
  const budget = await readRunBudget(tx, runId);
  const month = await readMonthBudget(tx);
  const blocked =
    (last?.outcome === "limit_reached"
      ? await whyStillRefused(tx, runId, last.id, budget, month)
      : undefined) ?? whyLimited(budget, month, false);
  if (blocked) {
    await pause(tx, run, blocked);
    return null;
  }
  const attemptId = `draft-${String(count + 1)}`;
  const microUsd = Math.min(moneyLeft(budget), moneyLeft(month), maxMicroUsd);
  await recorder(
    tx,
    runId,
  )({
    type: "attempt.started",
    attemptId,
    payload: { role: "brief-writer", model, reservedMicroUsd: microUsd, minutes: DRAFT_MINUTES },
  });
  return { attemptId, microUsd };
}

export type DraftEnd = { outcome: "drafted"; brief: Brief } | AttemptEnd;

/** Records how a draft ended, and offers the brief to a person if there is one. */
export async function finishDraft(
  tx: Transaction,
  runId: string,
  { attemptId }: StartedDraft,
  end: DraftEnd,
  workedMs: number,
): Promise<void> {
  await lockRun(tx, runId);
  await recordMeasured(tx, runId, { attemptId });
  await warnAboutSpend(tx, runId);
  const ended = end.outcome === "drafted" ? ({ outcome: "completed" } as const) : end;
  await recordAttemptEnd(tx, runId, { attemptId }, ended, workedMs);

  const run = await lockRun(tx, runId);
  // With a brief, the run waits for a person in any case, which is what a pause asks for.
  if (end.outcome === "drafted" && run.requested !== "stop") {
    const briefVersion = await saveBrief(tx, runId, end.brief);
    await recorder(tx, runId)({ type: "run.brief_ready", payload: { briefVersion } });
    return;
  }
  if (run.requested) {
    await settleRequest(tx, run);
    return;
  }
  const why =
    end.outcome === "drafted" ? undefined : await whyPauseAfter(tx, runId, attemptId, end);
  if (why) await pause(tx, run, why);
}

/** Decides what a running run does next, and reserves the money for it if that is an attempt. */
export async function startBuild(
  tx: Transaction,
  runId: string,
  model: string,
): Promise<NextBuild> {
  await lockMonth(tx);
  const run = await lockRun(tx, runId);
  if (run.status === "drafting") return { next: "draft" };
  // A stretch that began by resuming a check has nothing to build first.
  if (run.status === "checking") return { next: "check" };
  if (run.status !== "running") return { next: "nothing" };
  if (run.requested) {
    await settleRequest(tx, run);
    return { next: "nothing" };
  }
  const record = recorder(tx, runId);

  const work = await readWork(tx, runId);
  const isFinished = work.attempt?.outcome === "completed" && !work.attempt.isChecked;
  // A message that arrived too late for the last agent goes to a new one before the checks. So does
  // work whose check a person paused and sent back.
  const needsAgent = work.waitingMessages.length > 0 || work.isSentBack;
  if (isFinished && work.commit && !needsAgent) {
    await record({ type: "run.checks_started", payload: { commit: work.commit.hash } });
    return { next: "check" };
  }

  const budget = await readRunBudget(tx, runId);
  const month = await readMonthBudget(tx);
  const command = await readCheckCommand(tx, runId);
  const last = work.attempt;
  // Before the agent, because work that cannot be checked is not worth paying for.
  const blocked =
    (last?.outcome === "limit_reached"
      ? await whyStillRefused(tx, runId, last.id, budget, month)
      : undefined) ??
    whyLimited(budget, month) ??
    (hasSecret(command) ? SECRET_IN_CHECK : undefined);
  if (blocked) {
    await pause(tx, run, blocked);
    return { next: "nothing" };
  }

  const attemptId = `attempt-${String(work.attempts + 1)}`;
  const microUsd = Math.min(moneyLeft(budget), moneyLeft(month));
  const minutes = Math.floor(budget.limits.minutes - budget.workedMs / 60_000);
  await record({
    type: "attempt.started",
    taskId: work.task.id,
    attemptId,
    payload: { role: "implementer", model, reservedMicroUsd: microUsd, minutes },
  });
  return {
    next: "attempt",
    attempt: {
      attemptId,
      taskId: work.task.id,
      branch: work.task.branch,
      ...(work.commit && { commit: work.commit.hash }),
      microUsd,
      minutes,
      startedAt: Date.now(),
      messages: work.waitingMessages,
    },
  };
}

/** Records a new sandbox, and returns whether a person has asked the run to pause or stop. */
export async function recordSandbox(
  tx: Transaction,
  runId: string,
  sandbox: { provider: string; id: string },
  { purpose, workId, taskId }: SandboxUse,
): Promise<{ requested: boolean }> {
  await recorder(
    tx,
    runId,
  )({
    type: "sandbox.created",
    ...(taskId !== undefined && { taskId }),
    ...(purpose === "agent" && { attemptId: workId }),
    payload: { sandboxId: sandbox.id, provider: sandbox.provider, purpose },
  });
  return { requested: (await lockRun(tx, runId)).requested !== null };
}

/** Whether a person has asked the run to pause or stop. */
export async function isRequested(tx: Transaction, runId: string): Promise<boolean> {
  return (await lockRun(tx, runId)).requested !== null;
}

/** Records that an agent was started with these messages in its instructions. */
export async function recordMessagesGiven(
  tx: Transaction,
  runId: string,
  { attemptId, taskId, messages }: StartedAttempt,
): Promise<void> {
  await lockRun(tx, runId);
  const waiting = await readWaitingMessages(tx, runId);
  for (const messageId of messages.filter((id) => waiting.includes(id))) {
    await recorder(
      tx,
      runId,
    )({ type: "steer.delivered", taskId, attemptId, payload: { messageId } });
  }
}

export interface AgentProgress {
  requested: "pause" | "stop" | null;
  waitingMessages: string[];
  overBudget: boolean;
}

/** Copies a batch of an agent's own events into the log, and returns what the agent must be told. */
export async function recordProgress(
  tx: Transaction,
  runId: string,
  attempt: StartedAttempt,
  seen: SeenEvent[],
  workedMs: number,
): Promise<AgentProgress> {
  const run = await lockRun(tx, runId);
  await saveWorkedTime(tx, runId, attempt.attemptId, workedMs);
  const where = { taskId: attempt.taskId, attemptId: attempt.attemptId };
  const agent = { kind: "agent", id: attempt.attemptId } as const;
  const record = recorder(tx, runId);
  let waitingMessages = await readWaitingMessages(tx, runId);
  await endLostLookups(tx, { runId, attemptId: attempt.attemptId }, MAX_LOOKUP_MS);
  const spending = await readAttemptSpending(tx, runId, attempt.attemptId);
  let reported = 0;

  for (const item of seen) {
    if ("words" in item) {
      await recordAgentText(tx, runId, { attemptId: attempt.attemptId, ...item.words });
      continue;
    }
    const { event, durationMs } = item;
    switch (event.type) {
      case "action_started": {
        const { actionId, kind, summary } = event;
        await record({
          type: "agent.action_started",
          ...where,
          actor: agent,
          payload: { actionId, kind, summary },
        });
        break;
      }
      case "action_finished": {
        const { actionId, outcome } = event;
        await record({
          type: "agent.action_finished",
          ...where,
          actor: agent,
          payload: {
            actionId,
            outcome,
            durationMs: durationMs ?? (await timeSinceAction(tx, runId, attempt, actionId)),
          },
        });
        break;
      }
      case "steer_received": {
        // An agent may only confirm a message that was really sent, and only once.
        const { messageId } = event;
        if (!waitingMessages.includes(messageId)) break;
        waitingMessages = waitingMessages.filter((id) => id !== messageId);
        await record({ type: "steer.delivered", ...where, payload: { messageId } });
        break;
      }
      case "usage": {
        // What the proxy measured counts instead, if there is any. An agent can report anything.
        if (spending.isMeasured) break;
        const { totalMicroUsd, tokens } = event;
        reported = Math.max(reported, totalMicroUsd);
        await record({ type: "spend.recorded", ...where, payload: { totalMicroUsd, tokens } });
        break;
      }
    }
  }
  const hasNew = await recordMeasured(tx, runId, where, spending);
  if (seen.length > 0 || hasNew) await warnAboutSpend(tx, runId);
  const overBudget = spending.isAtLimit || reported >= attempt.microUsd;
  return { requested: run.requested, waitingMessages, overBudget };
}

/** Records what the egress proxy measured, if the log does not say so yet. */
async function recordMeasured(
  tx: Transaction,
  runId: string,
  where: { attemptId: string; taskId?: string },
  spending?: AttemptSpending,
): Promise<boolean> {
  const { spentMicroUsd, recordedMicroUsd, tokens } =
    spending ?? (await readAttemptSpending(tx, runId, where.attemptId));
  if (spentMicroUsd <= recordedMicroUsd) return false;
  await recorder(
    tx,
    runId,
  )({ type: "spend.recorded", ...where, payload: { totalMicroUsd: spentMicroUsd, tokens } });
  return true;
}

/** For an action that began before the server restarted. An action that never began took no time. */
async function timeSinceAction(
  tx: Transaction,
  runId: string,
  { attemptId }: StartedAttempt,
  actionId: string,
): Promise<number> {
  const startedAt = await readActionStart(tx, runId, attemptId, actionId);
  return startedAt ? Math.max(0, Date.now() - startedAt.getTime()) : 0;
}

/** Warns once for each limit, when 80% of it is spent. */
async function warnAboutSpend(tx: Transaction, runId: string) {
  const budgets = {
    run: await readRunBudget(tx, runId),
    month: await readMonthBudget(tx),
  };
  for (const scope of ["run", "month"] as const) {
    const { spentMicroUsd, limitMicroUsd } = budgets[scope];
    if (spentMicroUsd < limitMicroUsd * 0.8) continue;
    if (await wasWarned(tx, runId, scope, limitMicroUsd)) continue;
    await recorder(
      tx,
      runId,
    )({ type: "budget.warned", payload: { scope, spentMicroUsd, limitMicroUsd } });
  }
}

/** How an attempt ended, before the state of the run is taken into account. */
export type AttemptEnd = (
  | { outcome: "completed" | "limit_reached" | "interrupted" }
  | { outcome: "needs_input"; question: string }
  | { outcome: "failed"; failure: AttemptFailure; pause: Pause }
) & { transcript?: TranscriptRef; commit?: string; files?: FileChange[] };

export interface EndedSandbox {
  id: string;
  reason: "finished" | "lost";
}

const payloadOf = (end: AttemptEnd, workedMs: number) => ({
  outcome: end.outcome,
  ...(end.commit !== undefined && { commit: end.commit }),
  ...(end.transcript && { transcript: end.transcript }),
  ...(end.outcome === "needs_input" && { question: end.question }),
  ...(end.outcome === "failed" && { failure: end.failure }),
  workedMs,
});

async function recordAttemptEnd(
  tx: Transaction,
  runId: string,
  where: { taskId?: string; attemptId: string },
  end: AttemptEnd,
  workedMs: number,
): Promise<void> {
  const record = recorder(tx, runId);
  for (const payload of end.files ?? []) await record({ type: "file.changed", ...where, payload });
  await record({ type: "attempt.finished", ...where, payload: payloadOf(end, workedMs) });
}

/** Records the end of an attempt with whatever follows from it, and whether to carry on. */
export async function finishBuild(
  tx: Transaction,
  runId: string,
  { attemptId, taskId }: StartedAttempt,
  end: AttemptEnd,
  workedMs: number,
  sandbox?: EndedSandbox,
): Promise<{ carryOn: boolean }> {
  // The agent's last requests may have ended since anyone looked.
  await lockRun(tx, runId);
  await endLostLookups(tx, { runId, attemptId }, 0);
  await recordMeasured(tx, runId, { attemptId, taskId });
  await warnAboutSpend(tx, runId);
  await recordAttemptEnd(tx, runId, { taskId, attemptId }, end, workedMs);
  if (sandbox) {
    await recorder(
      tx,
      runId,
    )({
      type: "sandbox.ended",
      taskId,
      payload: { sandboxId: sandbox.id, reason: sandbox.reason },
    });
  }

  const run = await lockRun(tx, runId);
  if (run.requested) {
    await settleRequest(tx, run);
    return { carryOn: false };
  }
  const why = await whyPauseAfter(tx, runId, attemptId, end);
  if (why) await pause(tx, run, why);
  return { carryOn: !why };
}

async function whyPauseAfter(
  tx: Transaction,
  runId: string,
  attemptId: string,
  end: AttemptEnd,
): Promise<Pause | undefined> {
  switch (end.outcome) {
    case "completed": {
      // Earlier work goes to the check even if this agent changed nothing. It may not have been
      // checked yet, or may have failed for a reason that needs no change.
      const { commit, waitingMessages } = await readWork(tx, runId);
      if (commit || waitingMessages.length > 0) return undefined;
      return {
        reason: "no_progress",
        explanation:
          "The agent finished without changing anything. Send it a message, then resume.",
      };
    }
    case "needs_input":
      return { reason: "question", explanation: end.question };
    case "failed":
      return end.pause;
    case "limit_reached": {
      const [run, month] = [await readRunBudget(tx, runId), await readMonthBudget(tx)];
      return (
        // First, because it says how much is needed.
        (await whyStillRefused(tx, runId, attemptId, run, month)) ??
        whyLimited(run, month) ?? {
          reason: "run_limit",
          explanation:
            "The agent reached its limit before the work was finished. Resume to continue.",
        }
      );
    }
    case "interrupted":
      return {
        reason: "internal_error",
        explanation: "The agent ended early without being asked to. Resume the run to try again.",
      };
  }
}

export interface StartedCheck {
  checkId: string;
  command: string;
  commit: string;
  maxSeconds: number;
}

/** Starts a check of the newest work, unless it has already passed. */
export async function startCheck(tx: Transaction, runId: string): Promise<StartedCheck | null> {
  const run = await lockRun(tx, runId);
  if (run.status !== "checking") return null;
  if (run.requested) {
    await settleRequest(tx, run);
    return null;
  }
  const { commit, checks } = await readWork(tx, runId);
  if (!commit) throw new Error(`Run ${runId} is checking without a commit`);
  if (commit.check?.result === "passed") return null;

  const budget = await readRunBudget(tx, runId);
  const command = await readCheckCommand(tx, runId);
  const blocked = whyLimited(budget) ?? (hasSecret(command) ? SECRET_IN_CHECK : undefined);
  if (blocked) {
    await pause(tx, run, blocked);
    return null;
  }
  const checkId = `check-${String(checks + 1)}`;
  await recorder(
    tx,
    runId,
  )({ type: "check.started", payload: { checkId, command, commit: commit.hash } });
  return {
    checkId,
    command,
    commit: commit.hash,
    maxSeconds: Math.floor(budget.limits.minutes * 60 - budget.workedMs / 1000),
  };
}

export type CheckEnd =
  | { result: "passed" | "failed"; exitCode: number | null; durationMs: number; hasLog: true }
  /** With no problem, a person asked the run to pause or stop. */
  | { result: "could_not_run"; durationMs: number; pause?: Pause; hasLog?: true };

/** Records a check's result with whatever follows from it, and says what is next. */
export async function finishCheck(
  tx: Transaction,
  runId: string,
  { checkId }: StartedCheck,
  end: CheckEnd,
  sandbox?: EndedSandbox,
): Promise<{ next: "build" | "push" | "nothing" }> {
  const record = recorder(tx, runId);
  await record({
    type: "check.finished",
    payload: {
      checkId,
      result: end.result,
      exitCode: end.result === "could_not_run" ? null : end.exitCode,
      durationMs: end.durationMs,
      ...("hasLog" in end && { log: { id: logId(checkId), mediaType: "text/plain" } }),
    },
  });
  if (sandbox) {
    await record({
      type: "sandbox.ended",
      payload: { sandboxId: sandbox.id, reason: sandbox.reason },
    });
  }

  const run = await lockRun(tx, runId);
  if (run.requested) {
    await settleRequest(tx, run);
    return { next: "nothing" };
  }
  if (end.result === "passed") return { next: "push" };
  if (end.result === "could_not_run") {
    await pause(
      tx,
      run,
      end.pause ?? { reason: "internal_error", explanation: "The check was ended early." },
    );
    return { next: "nothing" };
  }
  const failures = await countFailedChecks(tx, run);
  if (failures >= MAX_FAILED_CHECKS) {
    await pause(
      tx,
      run,
      {
        reason: "check_keeps_failing",
        explanation: `The check has failed ${String(failures)} times in a row. Send the agent a message, then resume.`,
      },
      "running",
    );
    return { next: "nothing" };
  }
  await record({ type: "run.sent_back", payload: { checkId } });
  return { next: "build" };
}

/** Work that has passed its check. */
export interface StartedPush {
  branch: string;
  commit: string;
  firstCommit: string;
  title: string;
  /** The check that it passed. */
  command: string;
}

/**
 * Begins to push the newest work if its check has passed. A pause or a stop that a person asked for
 * before this comes first. One that they ask for later no longer holds up the pull request.
 */
export async function startPush(tx: Transaction, runId: string): Promise<StartedPush | null> {
  const run = await lockRun(tx, runId);
  if (run.status !== "checking") return null;
  if (run.requested) {
    await settleRequest(tx, run);
    return null;
  }
  const work = await readWorkToPush(tx, runId);
  if (!work) throw new Error("The newest work has not passed its check");
  return work;
}

export async function recordPush(
  tx: Transaction,
  runId: string,
  { branch, commit }: StartedPush,
): Promise<void> {
  await lockRun(tx, runId);
  // A run that paused before its pull request was open pushes the same work again.
  if (await isBranchPushed(tx, runId, commit)) return;
  await recorder(tx, runId)({ type: "branch.pushed", payload: { branch, commit } });
}

/** Records the pull request, or why there is none yet. */
export async function finishPush(
  tx: Transaction,
  runId: string,
  { branch, commit }: StartedPush,
  end: { pullRequest: PullRequest } | { pause: Pause },
): Promise<void> {
  const run = await lockRun(tx, runId);
  if ("pullRequest" in end) {
    const { number, url } = end.pullRequest;
    await recorder(
      tx,
      runId,
    )({ type: "run.pull_request_opened", payload: { number, url, branch, commit } });
  } else if (run.requested) await settleRequest(tx, run);
  else await pause(tx, run, end.pause);
}

export const logId = (checkId: string): string => `${checkId}-log`;

/**
 * Whether work must be closed. A person may have started a new stretch since, which must be left
 * alone.
 */
function mustClose(run: RunView, stretch: number, isUnexpected: boolean): boolean {
  if (run.stretch !== stretch) return false;
  if (run.requested) return true;
  return isUnexpected && ["drafting", "running", "checking"].includes(run.status);
}

/** What a sandbox is for. Each attempt or check has exactly one, so this gives it its key. */
export interface SandboxUse {
  purpose: "agent" | "checks";
  /** The attempt or check that it is for. */
  workId: string;
  taskId?: string;
}

/** Returns nothing when there is nothing to close. */
export async function readWorkToClose(
  tx: Transaction,
  runId: string,
  stretch: number,
  isUnexpected: boolean,
): Promise<UnfinishedWork | null> {
  const run = await lockRun(tx, runId);
  if (!mustClose(run, stretch, isUnexpected)) return null;
  return readUnfinishedWork(tx, runId);
}

/**
 * Records what an agent wrote and spent, and which messages it had, while no workflow was following
 * it. Does nothing if its attempt has ended.
 */
export async function recordLeft(
  tx: Transaction,
  runId: string,
  attemptId: string,
  { usage, confirmed, words }: LeftByAgent,
): Promise<void> {
  await lockRun(tx, runId);
  const { attempts } = await readUnfinishedWork(tx, runId);
  if (!attempts.some(({ id }) => id === attemptId)) return;
  for (const chunk of words) await recordAgentText(tx, runId, { attemptId, ...chunk });
  const record = recorder(tx, runId);
  const had = [...(await readMessagesBefore(tx, runId, attemptId)), ...confirmed];
  // An agent may only confirm a message that was really sent, and only once.
  for (const messageId of await readWaitingMessages(tx, runId)) {
    if (!had.includes(messageId)) continue;
    await record({ type: "steer.delivered", attemptId, payload: { messageId } });
  }
  await endLostLookups(tx, { runId, attemptId }, MAX_LOOKUP_MS);
  const spending = await readAttemptSpending(tx, runId, attemptId);
  if (usage && !spending.isMeasured) {
    const { totalMicroUsd, tokens } = usage;
    await record({ type: "spend.recorded", attemptId, payload: { totalMicroUsd, tokens } });
  }
  await recordMeasured(tx, runId, { attemptId }, spending);
  await warnAboutSpend(tx, runId);
}

/**
 * Records a sandbox that was found, and destroyed, only after the server had died creating it. Does
 * nothing if another recovery already recorded it.
 */
export async function recordFoundSandbox(
  tx: Transaction,
  runId: string,
  sandbox: SandboxRef,
  use: SandboxUse,
): Promise<void> {
  await lockRun(tx, runId);
  const { attempts, checks } = await readUnfinishedWork(tx, runId);
  const work = (use.purpose === "agent" ? attempts : checks).find(({ id }) => id === use.workId);
  if (!work || work.sandbox) return;
  await recordSandbox(tx, runId, sandbox, use);
  await recorder(
    tx,
    runId,
  )({ type: "sandbox.ended", payload: { sandboxId: sandbox.id, reason: "finished" } });
}

/** What could still be saved from an attempt that is being closed. */
export interface KeptWork {
  attemptId: string;
  workedMs: number;
  commit?: string;
  files?: FileChange[];
  transcript?: TranscriptRef;
  /** How its agent ended, if it did so by itself. */
  end?: AttemptEnd;
}

/**
 * Closes whatever the log says is unfinished, after its sandboxes were destroyed. Then it pauses or
 * stops the run if someone asked, or pauses it because of `unexpected`. It does nothing if a person
 * has started a new stretch of work since.
 */
export async function closeUnfinishedWork(
  tx: Transaction,
  runId: string,
  stretch: number,
  kept: KeptWork[],
  unexpected?: string,
): Promise<void> {
  const run = await lockRun(tx, runId);
  if (!mustClose(run, stretch, unexpected !== undefined)) return;

  const record = recorder(tx, runId);
  const { attempts, checks, sandboxes } = await readUnfinishedWork(tx, runId);
  const message = plainText(unexpected ?? "The work was ended early.", 2000);
  for (const { id, taskId } of attempts) {
    await endLostLookups(tx, { runId, attemptId: id }, 0);
    await recordMeasured(tx, runId, { attemptId: id, ...(taskId !== null && { taskId }) });
  }
  if (attempts.length > 0) await warnAboutSpend(tx, runId);
  const unexplained: Pause = { reason: "internal_error", explanation: message };
  const ends = attempts.map(({ id, taskId }) => {
    const { end, commit, files, transcript, workedMs } = kept.find(
      ({ attemptId }) => attemptId === id,
    ) ?? { workedMs: 0 };
    return {
      ...{ id, taskId, workedMs },
      end: {
        ...(end ?? {
          ...{ outcome: "failed" as const, failure: { code: "other" as const, message } },
          pause: unexplained,
        }),
        ...(commit !== undefined && { commit }),
        ...(files && { files }),
        ...(transcript && { transcript }),
      },
    };
  });
  for (const { id, taskId, workedMs, end } of ends) {
    const where = { ...(taskId !== null && { taskId }), attemptId: id };
    await recordAttemptEnd(tx, runId, where, end, workedMs);
  }
  for (const { id } of checks) {
    // Nobody knows how long it ran before the server stopped, so none of it is held against the run.
    const durationMs = 0;
    await record({
      type: "check.finished",
      payload: { checkId: id, result: "could_not_run", exitCode: null, durationMs },
    });
  }
  for (const { id } of sandboxes) {
    await record({ type: "sandbox.ended", payload: { sandboxId: id, reason: "finished" } });
  }
  if (run.requested) {
    await settleRequest(tx, run);
    return;
  }
  // An agent may have had a question, or a problem of its own.
  const [last] = ends;
  const why = last && (await whyPauseAfter(tx, runId, last.id, last.end));
  await pause(tx, run, why ?? unexplained);
}
