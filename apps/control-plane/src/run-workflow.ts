import type { AttemptFailure, ExecRef, SandboxRef, TranscriptRef } from "@artisan/core";
import { DBOS } from "@dbos-inc/dbos-sdk";

import {
  mustStopAt,
  type AgentBatch,
  type AlreadyKnown,
  type CheckProgress,
  type Outside,
} from "./outside.ts";
import {
  needsPerson,
  plainText,
  toProblem,
  withLimit,
  type Problem,
  type Result,
} from "./problem.ts";
import {
  closeUnfinishedWork,
  finishBuild,
  finishCheck,
  finishDraft,
  finishPush,
  isRequested,
  readWorkToClose,
  recordFoundSandbox,
  recordLeft,
  recordMessagesGiven,
  recordProgress,
  recordPush,
  recordSandbox,
  startBuild,
  startCheck,
  startDraft,
  startPush,
  type AttemptEnd,
  type CheckEnd,
  type DraftEnd,
  type EndedSandbox,
  type KeptWork,
  type SandboxUse,
  type StartedAttempt,
} from "./records.ts";
import type { Transact } from "./transact.ts";

type Next = "draft" | "build" | "check" | "push" | "nothing";
type CheckEnded = Exclude<CheckProgress, { kind: "running" }>;

/** Any longer and a person would wonder whether the run is stuck. */
const MAX_RETRY_MS = 60_000;
/** How often a call is tried before the attempt fails. Destroying a sandbox is tried for ever. */
const TRIES = 5;

export interface WorkflowOptions {
  model: string;
  stopGraceMs: number;
  retryMs: number;
  callMs: number;
}

/**
 * The work of one stretch. The first drafts a brief and ends when a person has to approve it. Any
 * other goes from an approval or resumption until its pull request is open, or the run pauses or
 * stops. It builds, checks, goes back to building when a check fails, and pushes the work
 * once one passes.
 *
 * DBOS replays this after a restart, feeding it the saved result of each finished step. So it
 * must take the same steps given the same results: anything that reads a clock, the database or
 * the outside world belongs in a step or a transaction.
 */
export class RunWorkflow {
  readonly #outside: Outside;
  readonly #transact: Transact;
  readonly #options: WorkflowOptions;
  /** The end of the last close of each run, so that the next can wait for it. */
  readonly #closing = new Map<string, Promise<void>>();

  constructor(outside: Outside, transact: Transact, options: WorkflowOptions) {
    this.#outside = outside;
    this.#transact = transact;
    this.#options = options;
  }

  async work(runId: string, stretch: number): Promise<void> {
    try {
      let next: Next = "build";
      while (next !== "nothing") {
        if (next === "build") next = await this.#build(runId);
        else if (next === "draft") next = await this.#draft(runId);
        else if (next === "check") next = await this.#check(runId);
        else next = await this.#push(runId);
      }
    } catch (error) {
      // Rethrows here if the workflow itself was cancelled, because the next step then fails too.
      const { message } = toProblem(error);
      await this.close(runId, stretch, `The harness failed unexpectedly: ${message}`);
    }
  }

  /**
   * Ends whatever the log says is unfinished, keeping what it can, then pauses or stops the run.
   * This works from the log alone, because the workflow that began the work may not exist any more.
   *
   * A pause, a stop and a recovery may all close one run. They take turns, because one could
   * otherwise destroy a sandbox while another is still saving the work in it.
   */
  async close(runId: string, stretch: number, unexpected?: string): Promise<void> {
    const before = this.#closing.get(runId);
    const closing = (before ?? Promise.resolve()).then(() =>
      this.#close(runId, stretch, unexpected),
    );
    const ended = closing.catch(() => undefined);
    this.#closing.set(runId, ended);
    try {
      await closing;
    } finally {
      if (this.#closing.get(runId) === ended) this.#closing.delete(runId);
    }
  }

  async #close(runId: string, stretch: number, unexpected?: string): Promise<void> {
    const work = await this.#transact("find-unfinished", (tx) =>
      readWorkToClose(tx, runId, stretch, unexpected !== undefined),
    );
    if (!work) return;

    const kept: KeptWork[] = [];
    for (const { id: attemptId, sandbox, branch, workedMs } of work.attempts) {
      const keep: KeptWork = { attemptId, workedMs };
      kept.push(keep);
      if (!sandbox || branch === null) continue;
      const ended = await this.#endAgent(runId, attemptId, sandbox);
      // Without an agent there is no work, and the code may have been only partly loaded.
      if (!ended) continue;
      const saved = await this.#retry("save-code", () =>
        this.#outside.saveCode(runId, { attemptId, branch }, sandbox),
      );
      // A transcript whose edits were lost would tell the next agent that they are done.
      if (!saved.ok) continue;
      if (ended.transcript) keep.transcript = ended.transcript;
      if (saved.value !== null) Object.assign(keep, saved.value);
      if (ended.end) keep.end = ended.end;
    }
    for (const sandbox of work.sandboxes) await this.#destroy(sandbox);
    for (const { id } of work.attempts) await this.#settleModelUse(runId, id);

    // The server may have died while creating these. Asking again with the same key finds one that
    // exists. If the provider cannot say, its own time limit ends it, and no agent ever ran in it.
    const unrecorded: SandboxUse[] = [
      ...work.attempts
        // Drafting a brief uses none.
        .filter(({ sandbox, taskId }) => !sandbox && taskId !== null)
        .map(({ id, taskId }) => ({
          purpose: "agent" as const,
          workId: id,
          ...(taskId !== null && { taskId }),
        })),
      ...work.checks
        .filter(({ sandbox }) => !sandbox)
        .map(({ id }) => ({ purpose: "checks" as const, workId: id })),
    ];
    for (const use of unrecorded) {
      const found = await this.#createSandbox(runId, use, 1);
      if (!found.ok) continue;
      await this.#destroy(found.value);
      await this.#transact("record-found-sandbox", (tx) =>
        recordFoundSandbox(tx, runId, found.value, use),
      );
    }
    await this.#transact("close", (tx) =>
      closeUnfinishedWork(tx, runId, stretch, kept, unexpected),
    );
  }

  /**
   * Stops an agent that nothing is following, records what it left and returns its transcript, and
   * how it ended if that was before it was stopped. Returns nothing if there is no agent. It never
   * gives up looking for one, because the caller would then destroy work, and leave out what it
   * cost, without knowing that there is any.
   */
  async #endAgent(
    runId: string,
    attemptId: string,
    sandbox: SandboxRef,
  ): Promise<{ transcript?: TranscriptRef; end?: AttemptEnd } | undefined> {
    const found = await this.#retry(
      "find-agent",
      () => this.#outside.findAgent(runId, attemptId, sandbox),
      { tries: Infinity },
    );
    const agent = found.ok ? found.value : null;
    if (!agent) {
      await this.#recordHeard(runId, attemptId);
      return undefined;
    }
    const left = await this.#retry(
      "end-agent",
      () => this.#outside.endAgent(runId, attemptId, agent),
      {
        limitMs: Infinity,
      },
    );
    if (!left.ok) {
      await this.#recordHeard(runId, attemptId);
      return {};
    }
    await this.#transact("record-left", (tx) => recordLeft(tx, runId, attemptId, left.value));
    const { transcript, finished } = left.value;
    return {
      ...(transcript && { transcript }),
      ...(finished && finished.outcome !== "interrupted" && { end: toAttemptEnd(finished) }),
    };
  }

  /** Records what an agent wrote and spent, as far as it was read before it went out of reach. */
  async #recordHeard(runId: string, attemptId: string): Promise<void> {
    const heard = await this.#retry("read-heard", () => this.#outside.readHeard(runId, attemptId));
    if (!heard.ok || !heard.value) return;
    const left = heard.value;
    await this.#transact("record-heard", (tx) => recordLeft(tx, runId, attemptId, left));
  }

  /**
   * Drafts the brief with one request to a model, and then waits for a person. A pause or a stop
   * comes after the request, because one that is broken off costs as much and brings nothing.
   */
  async #draft(runId: string): Promise<Next> {
    const draft = await this.#transact("start-draft", (tx) =>
      startDraft(tx, runId, this.#outside.briefWriter),
    );
    if (!draft) return "nothing";
    const drafted = await this.#retry(
      "draft-brief",
      () => this.#outside.draftBrief(runId, draft.attemptId),
      // It ends by itself. Not waiting for that would leave its cost unknown.
      { limitMs: Infinity },
    );
    const end: DraftEnd = !drafted.ok
      ? failed(drafted.problem)
      : drafted.value.outcome === "failed"
        ? failed(drafted.value.problem)
        : drafted.value;
    await this.#transact("finish-draft", (tx) => finishDraft(tx, runId, draft, end, drafted.ms));
    return "nothing";
  }

  async #build(runId: string): Promise<Next> {
    const next = await this.#transact("start-build", (tx) =>
      startBuild(tx, runId, this.#options.model),
    );
    if (next.next !== "attempt") return next.next;
    const { attempt } = next;

    const { attemptId: workId, taskId } = attempt;
    const use = { purpose: "agent", workId, taskId } as const;
    const created = await this.#createSandbox(runId, use, attempt.minutes);
    if (!created.ok) return this.#finishBuild(runId, attempt, failed(created.problem), 0);
    const sandbox = created.value;

    const { requested } = await this.#transact("record-sandbox", (tx) =>
      recordSandbox(tx, runId, sandbox, use),
    );
    const worked = { ms: 0 };
    const end = requested
      ? ({ outcome: "interrupted" } as const)
      : await this.#runAgent(runId, attempt, sandbox, worked);
    const lost = end.outcome === "failed" && end.pause.reason === "sandbox_lost";
    await this.#destroy(sandbox);
    await this.#settleModelUse(runId, attempt.attemptId);
    return this.#finishBuild(runId, attempt, end, worked.ms, {
      id: sandbox.id,
      reason: lost ? "lost" : "finished",
    });
  }

  async #finishBuild(
    runId: string,
    attempt: StartedAttempt,
    end: AttemptEnd,
    workedMs: number,
    sandbox?: EndedSandbox,
  ): Promise<Next> {
    const { carryOn } = await this.#transact("finish-build", (tx) =>
      finishBuild(tx, runId, attempt, end, workedMs, sandbox),
    );
    return carryOn ? "build" : "nothing";
  }

  /**
   * Runs one agent to its end and saves its work. The caller destroys the sandbox. Adds the time it
   * was followed to `worked`.
   */
  async #runAgent(
    runId: string,
    attempt: StartedAttempt,
    sandbox: SandboxRef,
    worked: { ms: number },
  ): Promise<AttemptEnd> {
    const loaded = await this.#retry("load-code", () =>
      this.#outside.loadCode(runId, attempt.attemptId, sandbox, attempt.commit),
    );
    if (!loaded.ok) return failed(loaded.problem);
    const added = await this.#retry("add-originals", () =>
      this.#outside.addOriginals(runId, sandbox),
    );
    if (!added.ok) return failed(added.problem);
    // Loading can take minutes. Nothing that costs money starts after a person asked to stop.
    if (await this.#transact("read-request", (tx) => isRequested(tx, runId))) {
      return { outcome: "interrupted" };
    }

    const end = await this.#followAgent(runId, attempt, sandbox, worked);
    // The sandbox may still hold work worth keeping, however the agent ended.
    const saved = await this.#retry("save-code", () =>
      this.#outside.saveCode(runId, attempt, sandbox),
    );
    if (saved.ok) return { ...end, ...saved.value };
    // Why the agent failed says more than what followed from it. Its transcript is dropped, because
    // it would tell the next agent that the lost edits are done.
    if (end.outcome === "failed") {
      return { outcome: "failed", failure: end.failure, pause: end.pause };
    }
    const { reason, message } = saved.problem;
    return failed({ reason, message: `The agent's work could not be saved. ${message}` });
  }

  async #followAgent(
    runId: string,
    attempt: StartedAttempt,
    sandbox: SandboxRef,
    worked: { ms: number },
  ): Promise<AttemptEnd> {
    // An agent that cannot be reached may still be working and spending.
    const giveUp = async (problem: Problem): Promise<AttemptEnd> => {
      const ended = await this.#endAgent(runId, attempt.attemptId, sandbox);
      const transcript = ended?.transcript;
      return ended?.end ?? { ...failed(problem), ...(transcript && { transcript }) };
    };
    const started = await this.#retry("start-agent", () =>
      this.#outside.startAgent(runId, attempt, sandbox),
    );
    if (!started.ok) return giveUp(started.problem);
    const agent = started.value;
    if (attempt.messages.length > 0) {
      await this.#transact("record-messages", (tx) => recordMessagesGiven(tx, runId, attempt));
    }

    const known: AlreadyKnown = { requested: null, messages: [], isStopping: false };
    let seq = 0;
    let failures = 0;
    let stop: { reason: "pause" | "stop" | "limit_reached"; deadline: number } | undefined;

    for (;;) {
      // Only time in which the agent was followed counts, and not the setup before it.
      const leftMs = attempt.minutes * 60_000 - worked.ms;
      // The sandbox's own time goes on regardless, also while the server is down.
      const deadline = stop?.deadline;
      const read = await this.#step(
        "read-agent",
        () =>
          this.#outside.readAgent(
            ...([runId, attempt.attemptId, agent, seq, known] as const),
            deadline ?? Math.min(Date.now() + leftMs, mustStopAt(attempt)),
          ),
        Infinity,
      );
      worked.ms += read.ms;
      if (!read.ok) {
        if (read.problem.reason === "sandbox_lost" || ++failures >= TRIES) {
          return giveUp(read.problem);
        }
        // The agent works on in the meantime.
        worked.ms += this.#wait(failures);
        await DBOS.sleepms(this.#wait(failures));
        continue;
      }
      failures = 0;
      const batch = read.value;
      seq = batch.seq;

      const progress = await this.#transact("record-progress", (tx) =>
        recordProgress(tx, runId, attempt, batch.events, worked.ms),
      );
      if (batch.finished) return toAttemptEnd(batch.finished, stop?.reason);
      if (stop && batch.now >= stop.deadline) {
        // The server may have been away since it asked the agent to stop. So this reads whatever is
        // left, and then destroying the sandbox ends the agent for certain.
        const { attemptId } = attempt;
        const left = await this.#retry(
          "read-left",
          () => this.#outside.readLeft(runId, attemptId, agent, this.#options.stopGraceMs / 3),
          { limitMs: Infinity },
        );
        if (left.ok) {
          await this.#transact("record-left", (tx) => recordLeft(tx, runId, attemptId, left.value));
          if (left.value.finished) return toAttemptEnd(left.value.finished, stop.reason);
        } else {
          await this.#recordHeard(runId, attemptId);
        }
        return { outcome: stop.reason === "limit_reached" ? "limit_reached" : "interrupted" };
      }

      const isOutOfTime = worked.ms >= attempt.minutes * 60_000 || batch.now >= mustStopAt(attempt);
      const isOver = progress.overBudget || isOutOfTime;
      const reason = progress.requested ?? (isOver ? "limit_reached" : undefined);
      known.requested = progress.requested;
      if (reason && !stop) {
        stop = { reason, deadline: batch.now + this.#options.stopGraceMs };
        known.isStopping = true;
        // If this fails, the deadline still ends the agent.
        const stopped = await this.#step(
          "stop-agent",
          () => this.#outside.stopAgent(agent, reason),
          Infinity,
        );
        worked.ms += stopped.ms;
      }
      for (const id of progress.waitingMessages) {
        if (stop || known.messages.includes(id)) continue;
        known.messages.push(id);
        // A message that does not arrive goes to the next agent.
        const steered = await this.#step(
          "steer-agent",
          () => this.#outside.steerAgent(runId, agent, id),
          Infinity,
        );
        worked.ms += steered.ms;
        // Only one for each batch, so that messages that hang cannot hide what the agent spends.
        break;
      }
      // A message that comes while the agent is stopping is not news, and waits for the next one.
      if (stop) known.messages = progress.waitingMessages;
    }
  }

  /** Takes work that passed its check to GitHub. Once this begins, it is not cut short. */
  async #push(runId: string): Promise<Next> {
    const work = await this.#transact("start-push", (tx) => startPush(tx, runId));
    if (!work) return "nothing";
    const finish = async (end: Parameters<typeof finishPush>[3]): Promise<Next> => {
      await this.#transact("finish-push", (tx) => finishPush(tx, runId, work, end));
      return "nothing";
    };
    const pauseFrom = ({ reason, message }: Problem) => ({ pause: pauseFor(reason, message) });

    // Each ends by itself. Not waiting for that would let code arrive after the run had stopped.
    const toItsEnd = { limitMs: Infinity };
    const pushed = await this.#retry(
      "push-branch",
      () => this.#outside.pushBranch(runId, work),
      toItsEnd,
    );
    if (!pushed.ok) return finish(pauseFrom(pushed.problem));
    await this.#transact("record-push", (tx) => recordPush(tx, runId, work));
    const opened = await this.#retry(
      "open-pull-request",
      () => this.#outside.openPullRequest(runId, work),
      toItsEnd,
    );
    return finish(opened.ok ? { pullRequest: opened.value } : pauseFrom(opened.problem));
  }

  async #check(runId: string): Promise<Next> {
    const check = await this.#transact("start-check", (tx) => startCheck(tx, runId));
    // Work that passed before the run paused only has to be pushed. If it paused now, nothing is.
    if (!check) return "push";
    const finish = async (end: CheckEnd, sandbox?: EndedSandbox) => {
      const { next } = await this.#transact("finish-check", (tx) =>
        finishCheck(tx, runId, check, end, sandbox),
      );
      return next;
    };

    // Always a new sandbox, so that nothing the agent did to its own can affect the result.
    const use = { purpose: "checks", workId: check.checkId } as const;
    const created = await this.#createSandbox(runId, use, check.maxSeconds / 60);
    if (!created.ok) return finish(couldNotRun(created.problem));
    const sandbox = created.value;
    const { requested } = await this.#transact("record-sandbox", (tx) =>
      recordSandbox(tx, runId, sandbox, use),
    );

    let workedMs = 0;
    const followToEnd = async (command: ExecRef): Promise<Result<CheckEnded>> => {
      for (let failures = 0; ;) {
        const step = await this.#step(
          "follow-check",
          () => this.#outside.followCheck(runId, check, command, workedMs),
          Infinity,
        );
        workedMs += step.ms;
        if (step.ok) {
          const progress = step.value;
          if (progress.kind !== "running") return { ok: true, value: progress };
          failures = 0;
          continue;
        }
        if (step.problem.reason === "sandbox_lost" || ++failures >= TRIES) return step;
        await DBOS.sleepms(this.#wait(failures));
      }
    };
    const run = async (): Promise<CheckEnd> => {
      if (requested) return { result: "could_not_run", durationMs: 0 };
      const loaded = await this.#retry("load-code", () =>
        this.#outside.loadCode(runId, check.checkId, sandbox, check.commit),
      );
      if (!loaded.ok) return couldNotRun(loaded.problem);
      if (await this.#transact("read-request", (tx) => isRequested(tx, runId))) {
        return { result: "could_not_run", durationMs: 0 };
      }
      const command = await this.#retry("start-check-command", () =>
        this.#outside.startCheck(runId, sandbox, check),
      );
      if (!command.ok) return couldNotRun(command.problem);
      const followed = await followToEnd(command.value);
      // Each step of following it counts, also one that failed.
      const durationMs = workedMs;
      if (!followed.ok) return { ...couldNotRun(followed.problem), durationMs };

      const { kind } = followed.value;
      if (kind === "requested") return { result: "could_not_run", durationMs };
      if (kind === "ended_early") {
        const message = "The check was cut off before it finished.";
        return { ...couldNotRun({ reason: "internal_error", message }), durationMs };
      }
      if (kind === "timed_out") {
        // It had all the time that the run had left, so this says nothing about the code.
        const explanation =
          "The check was still running when the run reached its time limit. If it needs more time, raise the limit. Then resume to run it again.";
        return {
          result: "could_not_run",
          durationMs,
          hasLog: true,
          pause: { reason: "run_limit", explanation },
        };
      }
      const exitCode = followed.value.code;
      return { result: exitCode === 0 ? "passed" : "failed", exitCode, durationMs, hasLog: true };
    };
    const end = await run();
    const lost = "pause" in end && end.pause.reason === "sandbox_lost";
    await this.#destroy(sandbox);
    return finish(end, { id: sandbox.id, reason: lost ? "lost" : "finished" });
  }

  /** Tries more than once, because a call that failed may still have made the sandbox. */
  #createSandbox(runId: string, use: SandboxUse, minutes: number) {
    return this.#retry("create-sandbox", () => this.#outside.createSandbox(runId, use, minutes));
  }

  /**
   * Keeps trying until the sandbox is gone, because until then something in it could be spending.
   * The run goes on showing what it was doing, or that a pause or stop was requested.
   */
  async #destroy(sandbox: SandboxRef): Promise<void> {
    await this.#retry("destroy-sandbox", () => this.#outside.destroySandbox(sandbox), {
      tries: Infinity,
    });
  }

  /** If this fails, requests with an unknown cost count at the most they could cost. */
  async #settleModelUse(runId: string, attemptId: string): Promise<void> {
    await this.#step(
      "settle-model-use",
      () => this.#outside.settleModelUse(runId, attemptId),
      Infinity,
    );
  }

  /** Also measures the call. Only one that limits its own time may go without a limit here. */
  #step<T>(
    name: string,
    work: () => Promise<T>,
    limitMs = this.#options.callMs,
  ): Promise<Result<T> & { ms: number }> {
    return DBOS.runStep(
      async (): Promise<Result<T> & { ms: number }> => {
        const begunAt = Date.now();
        const ms = () => Math.max(0, Date.now() - begunAt);
        try {
          const value = await (limitMs === Infinity ? work() : withLimit(work, limitMs));
          return { ok: true, value, ms: ms() };
        } catch (error) {
          return { ok: false, problem: toProblem(error), ms: ms() };
        }
      },
      { name },
    );
  }

  /**
   * Tries again after a failure, unless the sandbox is gone. Every call has an idempotency key or
   * can safely be repeated, and one that failed may still have had its effect: an agent whose start
   * seemed to fail could be spending.
   */
  async #retry<T>(
    name: string,
    work: () => Promise<T>,
    { tries = TRIES, limitMs }: { tries?: number; limitMs?: number } = {},
  ): Promise<Result<T> & { ms: number }> {
    for (let failures = 1; ; failures++) {
      const result = await this.#step(name, work, limitMs);
      if (result.ok || failures >= tries) return result;
      // Neither gets better by itself.
      if (result.problem.reason === "sandbox_lost" || needsPerson(result.problem.reason))
        return result;
      await DBOS.sleepms(this.#wait(failures));
    }
  }

  #wait(failures: number): number {
    return Math.min(MAX_RETRY_MS, this.#options.retryMs * 2 ** (failures - 1));
  }
}

function toAttemptEnd(
  finished: NonNullable<AgentBatch["finished"]>,
  stoppedFor?: "pause" | "stop" | "limit_reached",
): AttemptEnd {
  const transcript = finished.transcript && { transcript: finished.transcript };
  switch (finished.outcome) {
    case "needs_input":
      return { outcome: "needs_input", question: finished.question ?? "", ...transcript };
    case "failed": {
      const failure: AttemptFailure = finished.failure ?? { code: "other", message: "Unknown" };
      const reason =
        failure.code === "model_unavailable" ? "service_unavailable" : "internal_error";
      return {
        outcome: "failed",
        failure,
        pause: pauseFor(reason, failure.message),
        ...transcript,
      };
    }
    case "interrupted":
      // Agents need not say why they were stopped, so the harness goes by what it asked for.
      return {
        outcome: stoppedFor === "limit_reached" ? "limit_reached" : "interrupted",
        ...transcript,
      };
    default:
      return { outcome: finished.outcome, ...transcript };
  }
}

const pauseFor = (reason: Problem["reason"], message: string) => {
  // It says what a person has to do first.
  if (needsPerson(reason)) return { reason, explanation: plainText(message, 5000) };
  const what = {
    sandbox_lost: "The sandbox was lost.",
    service_unavailable: "A service the run needs is unavailable.",
    internal_error: "Something went wrong.",
  }[reason];
  return { reason, explanation: plainText(`${what} Resume to try again. ${message}`, 5000) };
};

const failed = ({ reason, message }: Problem): AttemptEnd => ({
  outcome: "failed",
  failure: { code: "other", message },
  pause: pauseFor(reason, message),
});

const couldNotRun = ({ reason, message }: Problem): CheckEnd => ({
  result: "could_not_run",
  durationMs: 0,
  pause: pauseFor(reason, message),
});
