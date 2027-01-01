import {
  LEAST_ATTEMPT,
  LOOKUP_COST,
  type ActionKind,
  type Limits,
  type MonthBudget,
  type PauseReason,
  type PreviewElement,
  type RunSummary,
} from "@artisan/core";

import {
  actionsOf,
  checksOf,
  workAhead,
  type Attempt,
  type RunView,
  type Segment,
  type Usage,
} from "./view.ts";

const MINUTE_MS = 60_000;

export const formatMoney = (microUsd: number): string => `$${(microUsd / 1_000_000).toFixed(2)}`;

/** Shown wherever a person sees or sets what a run may spend. See decision 27 for the amounts. */
export const LOOKUP_COSTS =
  "One lookup can go past the spending limit, charged to your API key. " +
  `A lookup is estimated to cost about ${formatMoney(LOOKUP_COST.usual)}, and a very long page could in theory make it about ${formatMoney(LOOKUP_COST.worst)}. ` +
  `If its real cost is not known, such as after a timeout, it counts as ${formatMoney(LOOKUP_COST.held)}, which is an estimate. ` +
  "In both cases, nothing more is looked up in the run, unless one went past the limit and you raise it.";
export const LOOKUP_WARNING = `If this repo allows web lookups, one${LOOKUP_COSTS.slice("One".length)}`;

/** Says that what counts for a lookup is not what it really cost. */
export const ESTIMATE_REASON = `What it really cost is not known, because no count of what it used was saved. It could be more, in theory about ${formatMoney(LOOKUP_COST.worst)}.`;

/** Reads an amount such as "$1.50" or "2". Null when it is not one. */
export function parseMoney(typed: string): number | null {
  const match = /^\s*\$?\s*(\d{1,7}(?:\.\d{1,2})?)\s*$/.exec(typed);
  return match ? Math.round(Number(match[1]) * 1_000_000) : null;
}

export function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${String(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${String(minutes)}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${String(Math.floor(minutes / 60))}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/** The time of day where the viewer is. */
export const formatClock = (at: number): string =>
  new Date(at).toLocaleTimeString("en-GB", { hourCycle: "h23" });

/** Why words cannot be sent, or null. A browser would cut them without a word. */
export const tooLong = (what: string, { length }: string, most: number): string | null =>
  length <= most
    ? null
    : `${what} has ${length.toLocaleString("en")} characters. It can have up to ${most.toLocaleString("en")}.`;

export const plural = (count: number, thing: string): string =>
  `${String(count)} ${thing}${count === 1 ? "" : "s"}`;

/** The kinds of work that each get a row in the chart. */
export type Work = "read" | "edit" | "run";
export const workOf = (kind: ActionKind): Work =>
  kind === "edit" ? "edit" : kind === "read" || kind === "search" ? "read" : "run";

const PAUSED_AS: Record<PauseReason, string> = {
  requested: "Paused",
  question: "The agent has a question",
  inputs_unusable: "Can’t draft a brief from this",
  run_limit: "Paused at its limit",
  month_limit: "Paused at the monthly limit",
  check_keeps_failing: "The check keeps failing",
  no_progress: "The agent changed nothing",
  sandbox_lost: "The sandbox was lost",
  service_unavailable: "A service is unavailable",
  pull_request_blocked: "Can’t open the pull request yet",
  internal_error: "The agent stopped early",
};

/** What a run in the list is doing, or why it waits. */
export function stateOf({ status, requested, pause, pullRequest }: RunSummary): string {
  if (requested) return requested === "stop" ? "Stopping" : "Pausing";
  switch (status) {
    case "drafting":
      return "Writing the brief";
    case "awaiting_approval":
      return "Waiting for approval";
    case "running":
      return "Building";
    case "checking":
      return "Checking the work";
    case "paused":
      return PAUSED_AS[pause ?? "requested"];
    case "stopped":
      return "Stopped";
    case "pull_request_open":
      return pullRequest
        ? `Pull request #${String(pullRequest.number)} is open`
        : "The pull request is open";
  }
}

/** One answer for each limit, such as whether the run is short of it. */
export interface PerLimit {
  money: boolean;
  time: boolean;
  sandboxes: boolean;
}

/** Which limits must leave room for this work. A check calls no model, so it needs no money. */
export const needsOf = (work: "agent" | "check" | "push"): PerLimit => ({
  money: work === "agent",
  time: work !== "push",
  sandboxes: work !== "push",
});

export const shortfallOf = (
  { spentMicroUsd, workedMs, sandboxes, limits }: Usage,
  needs: PerLimit,
  neededMicroUsd: number = LEAST_ATTEMPT.microUsd,
): PerLimit => ({
  money: needs.money && limits.microUsd - spentMicroUsd < neededMicroUsd,
  time: needs.time && limits.minutes * MINUTE_MS - workedMs < LEAST_ATTEMPT.ms,
  sandboxes: needs.sandboxes && sandboxes >= limits.sandboxes,
});

const pauseShortfall = (view: RunView) => shortfallOf(view.usage, needsOf(workAhead(view)));

/** Says which limit stops this work from starting, or null when none does. */
export function whyLimited(usage: Usage, needs: PerLimit): string | null {
  const { limits, spentMicroUsd } = usage;
  const short = shortfallOf(usage, needs);
  if (short.money) {
    return `The run has spent ${formatMoney(spentMicroUsd)} of its ${formatMoney(limits.microUsd)} limit. Raise the limit to continue.`;
  }
  if (short.time) {
    return `The run has less than a minute left of its limit of ${plural(limits.minutes, "minute")}. Raise the limit to continue.`;
  }
  if (short.sandboxes) {
    return `The run has used its limit of ${String(limits.sandboxes)} sandboxes. Raise the limit to continue.`;
  }
  return null;
}

export function headlineOf(view: RunView): string {
  if (view.requested) return view.requested === "stop" ? "Stopping" : "Pausing";
  switch (view.status) {
    case "drafting":
      return "Writing the brief";
    case "awaiting_approval":
      return "Waiting for approval";
    case "running":
      return checksOf(view).findLast((check) => check.result !== null)?.result === "failed"
        ? "Fixing a failed check"
        : "Building";
    case "checking":
      return view.segments.at(-1)?.kind === "check" && checksOf(view).at(-1)?.result === "passed"
        ? "Opening the pull request"
        : "Checking the work";
    case "paused": {
      if (!view.pause) return "Paused";
      const { money, time, sandboxes } = pauseShortfall(view);
      const isOnlyMoney = money && !time && !sandboxes;
      return view.pause.reason === "run_limit" && isOnlyMoney
        ? "Paused at its budget"
        : PAUSED_AS[view.pause.reason];
    }
    case "stopped":
      return "Stopped";
    case "pull_request_open":
      return view.pullRequest
        ? `Pull request #${String(view.pullRequest.number)} is open`
        : "The pull request is open";
  }
}

/** The line under the headline. `isCode` marks a command or action, shown as written. */
export function detailOf(view: RunView): { text: string; isCode: boolean; isLive: boolean } {
  const say = (text: string, isLive = false) => ({ text, isCode: false, isLive });
  if (view.requested)
    return say("The agent is being ended first, so nothing is left running.", true);

  switch (view.status) {
    case "awaiting_approval":
      return say("The brief is ready. Work starts once it’s approved.");
    case "paused":
      return say("Nothing is running until you decide.");
    case "stopped":
      return say("Nothing is running, and this run can’t be resumed.");
    case "pull_request_open":
      return say("All checks passed. It’s ready for your review.");
    case "drafting":
    case "running":
    case "checking": {
      const current = view.segments.at(-1);
      if (current?.kind === "check" && current.isOpen) {
        return { text: current.command, isCode: true, isLive: true };
      }
      if (current?.kind !== "attempt" || !current.isOpen) return say("Getting ready", true);
      // The last one, because an agent may do something else beside a lookup, or go on without it.
      const item = current.items.findLast(
        (one) => (one.kind === "action" || one.kind === "lookup") && one.isRunning,
      );
      if (item?.kind === "action") return { text: item.summary, isCode: true, isLive: true };
      return say(item ? "Looking something up on the web" : "The agent is thinking", true);
    }
  }
}

const times = (count: number): string =>
  count === 1 ? "once" : count === 2 ? "twice" : `${String(count)} times`;

/** One sentence that says what the chart shows. */
export function captionOf(view: RunView): string {
  const actions = actionsOf(view);
  const count = (work: Work) => actions.filter((action) => workOf(action.does) === work).length;
  const [reads, edits, runs] = [count("read"), count("edit"), count("run")];
  const parts = [
    ...(reads ? [`looked things up ${times(reads)}`] : []),
    ...(edits ? [`made ${plural(edits, "edit")}`] : []),
    ...(runs ? [`ran ${plural(runs, "command")}`] : []),
  ];
  const last = parts.pop();
  if (last === undefined) return "The agent hasn’t done anything yet.";
  const isOver = view.status === "pull_request_open" || view.status === "stopped";
  const did = parts.length > 0 ? `${parts.join(", ")} and ${last}` : last;
  return `${isOver ? "In all" : "So far"}, the agent ${did}.`;
}

export const phaseName = (segment: Segment): string => {
  if (segment.kind === "wait") return segment.for === "approval" ? "Waited for you" : "Paused";
  if (segment.kind === "check") return "Checks";
  return { brief: "Brief", build: "Build", fix: "Fix" }[segment.phase];
};

export const agentName = ({ role }: Attempt): string => {
  const words = role.replace("-", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
};

export const attemptStatus = ({ outcome }: Attempt): string => {
  switch (outcome) {
    case null:
      return "working";
    case "completed":
      return "finished";
    case "needs_input":
      return "asked a question";
    case "limit_reached":
      return "reached its limit";
    case "interrupted":
      return "ended early";
    case "failed":
      return "stopped early";
  }
};

/** What is still to come, for the end of the chart. */
export function phasesAhead(view: RunView): string[] {
  if (view.status === "stopped" || view.status === "pull_request_open") return [];
  const last = view.segments.findLast((segment) => segment.kind !== "wait");
  if (!last || (last.kind === "attempt" && last.phase === "brief")) {
    return ["Build", "Checks", "Pull request"];
  }
  const isChecking = last.kind === "check" && !last.isSentBack;
  return isChecking && last.result !== "could_not_run"
    ? ["Pull request"]
    : ["Checks", "Pull request"];
}

export interface PauseAsk {
  title: string;
  explanation: string;
  /** Limits that would let the run go on. Null when the ones it has are enough. */
  limits: Limits | null;
  shortfall: PerLimit;
  /** What the monthly limit has to become. Null when it has room, or is not what is short. */
  month: { suggested: number; least: number } | null;
  /** What the budget must have left. */
  neededMicroUsd: number;
  action: string;
}

/** Doubles a limit, or more if that is still not enough. */
const raise = (limit: number, needed: number) => limit * Math.max(2, Math.ceil(needed / limit));

const toCent = (microUsd: number) => Math.ceil(microUsd / 10_000) * 10_000;

/**
 * What a paused run needs from a person. `month` is how the monthly limit is now, if that is known
 * and is why the run is paused.
 */
export function pauseAskOf(view: RunView, month: MonthBudget | null = null): PauseAsk | null {
  if (!view.pause) return null;
  const { reason } = view.pause;
  const { limits, spentMicroUsd, workedMs, sandboxes } = view.usage;
  const needed = Math.max(LEAST_ATTEMPT.microUsd, view.pause.neededMicroUsd ?? 0);
  // With less, a new agent could start, but would soon be stopped again.
  const shortfall = shortfallOf(view.usage, needsOf(workAhead(view)), needed);
  const { money, time, sandboxes: sandbox } = shortfall;
  const isShort = money || time || sandbox;
  const monthNeeds = month ? month.spentMicroUsd + month.heldMicroUsd + needed : 0;
  const hasRoom = month !== null && monthNeeds <= month.limitMicroUsd;

  const title = (() => {
    if (reason === "question") return "Answer below, then continue";
    if (reason === "month_limit" && money && !hasRoom) return "Raise both limits to continue";
    if (reason === "month_limit" && !money) {
      if (hasRoom) return "The monthly limit has room again";
      return "Raise the monthly limit to continue";
    }
    if (money) return "Keep going with a bigger budget?";
    if (time) return "Keep going for longer?";
    if (reason === "pull_request_blocked") return "Clear the way, then continue";
    if (reason === "requested") return "Continue when you’re ready";
    if (reason === "check_keeps_failing") return "Tell the agent what to try";
    if (reason === "no_progress") return "Tell the agent what you expected";
    if (reason === "run_limit" && !sandbox) return "Keep going?";
    if (workAhead(view) === "push") return "Try to open the pull request again?";
    return "Try again with a new agent?";
  })();
  const needsSandbox = "Continuing needs one more sandbox than this run allows.";
  const isNew = sandbox && reason !== "run_limit";
  const why =
    reason === "month_limit" && hasRoom
      ? "It was raised, or other runs needed less than was held back for them."
      : view.pause.explanation;

  return {
    title,
    explanation: isNew ? `${why} ${needsSandbox}` : why,
    limits: isShort
      ? {
          microUsd: money ? raise(limits.microUsd, spentMicroUsd + needed) : limits.microUsd,
          minutes: time
            ? raise(limits.minutes, (workedMs + LEAST_ATTEMPT.ms) / MINUTE_MS)
            : limits.minutes,
          // One for an agent, and one for the check after it.
          sandboxes: sandbox ? sandboxes + 2 : limits.sandboxes,
        }
      : null,
    shortfall,
    month:
      reason === "month_limit" && month && !hasRoom
        ? { suggested: toCent(raise(month.limitMicroUsd, monthNeeds)), least: toCent(monthNeeds) }
        : null,
    neededMicroUsd: needed,
    action: sandbox && !money && !time ? "Allow it and continue" : "Continue",
  };
}

/**
 * Why new limits would not let more work start, or null when they would. "changed" leaves out the
 * limits that stay as they are, because a run may be using its last sandbox while it works.
 */
export function problemWith(
  { microUsd, minutes, sandboxes }: { [K in keyof Limits]: Limits[K] | null },
  usage: Usage,
  needs: PerLimit | "changed",
  neededMicroUsd: number = LEAST_ATTEMPT.microUsd,
): string | null {
  if (microUsd === null) return "Enter the budget as an amount, such as $2.";
  if (minutes === null) return "Enter the minutes as a whole number.";
  if (sandboxes === null) return "Enter the sandboxes as a whole number.";
  const short = shortfallOf(
    { ...usage, limits: { microUsd, minutes, sandboxes } },
    needs === "changed"
      ? {
          money: microUsd !== usage.limits.microUsd,
          time: minutes !== usage.limits.minutes,
          sandboxes: sandboxes !== usage.limits.sandboxes,
        }
      : needs,
    neededMicroUsd,
  );
  if (short.money) {
    const least = Math.ceil((usage.spentMicroUsd + neededMicroUsd) / 10_000) * 10_000;
    return `Enter a budget of at least ${formatMoney(least)}.`;
  }
  if (short.time) {
    const least = Math.ceil((usage.workedMs + LEAST_ATTEMPT.ms) / MINUTE_MS);
    return `Enter at least ${plural(least, "minute")}.`;
  }
  if (short.sandboxes) return `Enter at least ${String(usage.sandboxes + 1)} sandboxes.`;
  return null;
}

/** Why a new monthly limit would not let the run go on, or null when it would. */
export function problemWithMonth(microUsd: number | null, least: number): string | null {
  if (microUsd === null) return "Enter the monthly limit as an amount, such as $50.";
  return microUsd < least ? `Enter a monthly limit of at least ${formatMoney(least)}.` : null;
}

/** An element as a person would point at it, such as `button “Download CSV”`. */
export const nameElement = ({ tag, text }: PreviewElement): string =>
  text === undefined ? tag : `${tag} “${text.length > 60 ? `${text.slice(0, 59)}…` : text}”`;

/** Where the element is in the code. Null when the app does not say. */
export function placeElement({ component, file, line }: PreviewElement): string | null {
  const where = line === undefined ? file : `${String(file)}:${String(line)}`;
  return [component, where].filter((part) => part !== undefined).join(" in ") || null;
}
