import {
  applyRunEvent,
  LOOKUP_COST,
  MAX_LOOKUP_MS,
  type ActionKind,
  type ActiveStatus,
  type AgentRole,
  type AgentTextChunk,
  type AttemptOutcome,
  type Limits,
  type LookupResult,
  type PauseReason,
  type PreviewElement,
  type RunEvent,
  type RunInput,
  type RunState,
  type RunStatus,
} from "@artisan/core";

export interface Action {
  kind: "action";
  id: string;
  does: ActionKind;
  summary: string;
  from: number;
  to: number;
  /** Null while it runs, or when its agent ended before it did. */
  outcome: "ok" | "error" | null;
  isRunning: boolean;
}

export interface Message {
  kind: "message";
  id: string;
  at: number;
  text: string;
  /** What it is about, when it was written on the preview. */
  element: PreviewElement | null;
  isDelivered: boolean;
}

/** Something that the agent had looked up outside the repo. */
export interface Lookup {
  kind: "lookup";
  id: string;
  at: number;
  question: string;
  /** Null while the reader is at work, or when that was cut off. */
  result: LookupResult | null;
  isRunning: boolean;
  /** What counts for it, if its real cost is not known. */
  estimateMicroUsd: number | null;
}

export type AttemptItem =
  Action | Message | Lookup | { kind: "text"; id: string; at: number; text: string };

interface Span {
  id: string;
  from: number;
  /** The present, while it is open. */
  to: number;
  isOpen: boolean;
}

export interface Attempt extends Span {
  kind: "attempt";
  role: AgentRole;
  phase: "brief" | "build" | "fix";
  outcome: AttemptOutcome | null;
  /** The work that it saved, if it changed anything. */
  commit: string | null;
  items: AttemptItem[];
}

export interface Check extends Span {
  kind: "check";
  command: string;
  commit: string;
  result: "passed" | "failed" | "could_not_run" | null;
  isSentBack: boolean;
  messages: Message[];
}

/** Time in which nothing worked, because the run needed a person. */
export interface Wait extends Span {
  kind: "wait";
  for: "approval" | "pause";
  endedBy: "approved" | "resumed" | null;
  messages: Message[];
}

export type Segment = Attempt | Check | Wait;

export interface ChangedFile {
  path: string;
  change: "added" | "modified" | "deleted";
}

export interface Usage {
  /** What agents reported, or what the harness counted when the run last paused if that is more. */
  spentMicroUsd: number;
  /** How much of what counts is only what was held for lookups whose real cost is not known. */
  estimateMicroUsd: number;
  workedMs: number;
  sandboxes: number;
  limits: Limits;
}

/** Everything the screen shows about a run. */
export interface RunView {
  title: string;
  /** What the person gave it to start from, and when. */
  given: { inputs: RunInput[]; at: number };
  repoId: string;
  status: RunStatus;
  requested: "pause" | "stop" | null;
  /** The newest brief, which an approval must name. Null until there is one. */
  briefVersion: number | null;
  segments: Segment[];
  files: ChangedFile[];
  usage: Usage;
  pause: {
    reason: PauseReason;
    explanation: string;
    resumeTo: ActiveStatus;
    /** What the agent's next request may cost, if that did not fit in the limit. */
    neededMicroUsd?: number;
  } | null;
  pullRequest: { number: number; url: string } | null;
}

export const actionsOf = (view: RunView): Action[] =>
  view.segments.flatMap((segment) =>
    segment.kind === "attempt" ? segment.items.filter((item) => item.kind === "action") : [],
  );

export const checksOf = (view: RunView): Check[] =>
  view.segments.filter((segment) => segment.kind === "check");

/** What a paused run does first when it goes on. The workflow in the control plane decides alike. */
export function workAhead(view: RunView): "agent" | "check" | "push" {
  const messages = view.segments.flatMap((segment) =>
    segment.kind === "attempt"
      ? segment.items.filter((item) => item.kind === "message")
      : segment.messages,
  );
  // A check would show a waiting message to nobody.
  if (messages.some((message) => !message.isDelivered)) return "agent";
  const last = view.segments.findLast((segment) => segment.kind !== "wait");
  if (view.pause?.resumeTo === "checking") {
    return hasPassed(view) ? "push" : "check";
  }
  const isBuilt =
    last?.kind === "attempt" && last.role !== "brief-writer" && last.outcome === "completed";
  if (!isBuilt) return "agent";
  return hasPassed(view) ? "push" : "check";
}

/** Whether the newest work has passed its check. An agent may have run since and changed nothing. */
function hasPassed(view: RunView): boolean {
  const newest = view.segments.findLast(
    (segment) => segment.kind === "attempt" && segment.commit !== null,
  );
  const check = checksOf(view).findLast(
    ({ result, commit }) =>
      (result === "passed" || result === "failed") &&
      newest?.kind === "attempt" &&
      commit === newest.commit,
  );
  return check?.result === "passed";
}

const MAX_TITLE = 120;

/** The first line that was typed, or the issue. Once there is a brief, it has a title of its own. */
function titleOf(inputs: RunInput[]): string {
  for (const input of inputs) {
    if (input.kind !== "text") continue;
    const line = input.text.trim().split("\n")[0]?.trim() ?? "";
    if (line !== "") return line.length > MAX_TITLE ? `${line.slice(0, MAX_TITLE - 1)}…` : line;
  }
  const issue = inputs.find((input) => input.kind === "github-issue");
  return issue ? `Issue #${String(issue.number)} in ${issue.repo}` : "New run";
}

/** What two changes to one file amount to. */
function combine(
  before: ChangedFile["change"] | undefined,
  after: ChangedFile["change"],
): ChangedFile["change"] | null {
  if (before === "added") return after === "deleted" ? null : "added";
  if (before === "deleted" && after === "added") return "modified";
  return after;
}

/** What an agent writes arrives in chunks, and only an action or a message ends a text. */
function joinTexts(items: AttemptItem[]): AttemptItem[] {
  const joined: AttemptItem[] = [];
  for (const item of items) {
    const last = joined.at(-1);
    if (item.kind === "text" && last?.kind === "text") last.text += item.text;
    else joined.push(item);
  }
  return joined;
}

/**
 * Turns a run's events into what the screen shows at a moment. The run's state comes only from
 * `applyRunEvent`, so the screen cannot disagree with the stored run.
 */
export function buildRunView(events: RunEvent[], texts: AgentTextChunk[], now: number): RunView {
  const [first] = events;
  if (first?.type !== "run.created") throw new Error("A run starts with run.created");

  let state: RunState | null = null;
  let title = titleOf(first.payload.inputs);
  let limits = first.payload.limits;
  let sandboxes = 0;
  let briefVersion: number | null = null;
  let pause: RunView["pause"] = null;
  let pullRequest: RunView["pullRequest"] = null;
  const segments: Segment[] = [];
  const attempts = new Map<string, Attempt>();
  const checks = new Map<string, Check>();
  const actions = new Map<string, Action>();
  const messages = new Map<string, Message>();
  const lookups = new Map<string, Lookup>();
  const costs = new Map<string, number>();
  const reported = () => [...costs.values()].reduce((sum, cost) => sum + cost, 0);
  /** What the harness had counted by the last pause, and agents had not reported. */
  let unreported = 0;
  const worked = new Map<string, number>();
  const files = new Map<string, ChangedFile["change"]>();
  /** Where each item of an attempt belongs: after which event, and after how many texts there. */
  const places = new Map<AttemptItem, [seq: number, part: number]>();

  const wait = (reason: Wait["for"], event: RunEvent, at: number) => {
    const id = `wait-${String(event.seq)}`;
    segments.push({
      kind: "wait",
      id,
      for: reason,
      from: at,
      to: now,
      isOpen: true,
      endedBy: null,
      messages: [],
    });
  };
  const endWait = (at: number, endedBy: Wait["endedBy"]) => {
    const last = segments.at(-1);
    if (last?.kind === "wait" && last.isOpen)
      Object.assign(last, { to: at, isOpen: false, endedBy });
  };

  for (const event of events) {
    state = applyRunEvent(state, event);
    const at = Date.parse(event.at);

    switch (event.type) {
      case "run.brief_ready":
        briefVersion = event.payload.briefVersion;
        wait("approval", event, at);
        break;
      case "brief.edited":
        briefVersion = event.payload.version;
        break;
      case "run.approved":
        limits = event.payload.limits;
        endWait(at, "approved");
        break;
      case "run.limits_changed":
        limits = event.payload.limits;
        break;
      case "run.paused":
        pause = event.payload;
        unreported = Math.max(0, (event.payload.usedMicroUsd ?? 0) - reported());
        wait("pause", event, at);
        break;
      case "run.resumed":
        pause = null;
        endWait(at, "resumed");
        break;
      case "run.stopped":
        pause = null;
        endWait(at, null);
        break;
      case "run.sent_back": {
        const check = checks.get(event.payload.checkId);
        if (check) check.isSentBack = true;
        break;
      }
      case "run.pull_request_opened":
        pullRequest = { number: event.payload.number, url: event.payload.url };
        break;

      case "task.created":
        title = event.payload.title;
        break;
      case "sandbox.created":
        sandboxes += 1;
        break;

      case "attempt.started": {
        const { role } = event.payload;
        const lastCheck = [...checks.values()].findLast((check) => check.result !== null);
        const phase =
          role === "brief-writer" ? "brief" : lastCheck?.result === "failed" ? "fix" : "build";
        const attempt: Attempt = {
          kind: "attempt",
          id: event.attemptId,
          role,
          phase,
          from: at,
          to: now,
          isOpen: true,
          outcome: null,
          commit: null,
          items: [],
        };
        attempts.set(attempt.id, attempt);
        segments.push(attempt);
        break;
      }
      case "attempt.finished": {
        const attempt = attempts.get(event.attemptId);
        if (!attempt) break;
        const { outcome, commit = null } = event.payload;
        Object.assign(attempt, { to: at, isOpen: false, outcome, commit });
        if (event.payload.workedMs !== undefined) worked.set(attempt.id, event.payload.workedMs);
        for (const item of attempt.items) {
          if (item.kind === "action" && item.isRunning) {
            Object.assign(item, { to: at, isRunning: false });
          }
          if (item.kind === "lookup") item.isRunning = false;
        }
        break;
      }

      case "agent.action_started": {
        const { actionId, kind, summary } = event.payload;
        const action: Action = {
          kind: "action",
          id: actionId,
          does: kind,
          summary,
          from: at,
          to: now,
          outcome: null,
          isRunning: true,
        };
        // Two attempts may use the same action id, because agents choose them.
        actions.set(`${event.attemptId}/${actionId}`, action);
        places.set(action, [event.seq, 0]);
        attempts.get(event.attemptId)?.items.push(action);
        break;
      }
      case "agent.action_finished": {
        const action = actions.get(`${event.attemptId}/${event.payload.actionId}`);
        if (action) {
          Object.assign(action, { to: at, outcome: event.payload.outcome, isRunning: false });
        }
        break;
      }
      case "lookup.asked": {
        const { lookupId, question } = event.payload;
        const isRunning = now - at < MAX_LOOKUP_MS;
        const common = { at, question, result: null, isRunning, estimateMicroUsd: null };
        const lookup: Lookup = { kind: "lookup", id: lookupId, ...common };
        lookups.set(lookupId, lookup);
        places.set(lookup, [event.seq, 0]);
        attempts.get(event.attemptId)?.items.push(lookup);
        break;
      }
      case "lookup.finished": {
        const lookup = lookups.get(event.payload.lookupId);
        if (lookup) Object.assign(lookup, { result: event.payload.result, isRunning: false });
        break;
      }
      case "file.changed": {
        const { path } = event.payload;
        const change = combine(files.get(path), event.payload.change);
        if (change) files.set(path, change);
        else files.delete(path);
        break;
      }
      case "spend.recorded":
        costs.set(event.attemptId, event.payload.totalMicroUsd);
        break;

      case "steer.sent": {
        const { messageId, text } = event.payload;
        const element = event.version === 2 ? event.payload.element : null;
        const message: Message = {
          ...{ kind: "message", id: messageId, at, text, element },
          isDelivered: false,
        };
        messages.set(messageId, message);
        places.set(message, [event.seq, 0]);
        const last = segments.at(-1);
        if (last?.kind === "attempt") last.items.push(message);
        else last?.messages.push(message);
        break;
      }
      case "steer.delivered": {
        const message = messages.get(event.payload.messageId);
        if (message) message.isDelivered = true;
        break;
      }

      case "check.started": {
        const { checkId, command, commit } = event.payload;
        const check: Check = {
          kind: "check",
          id: checkId,
          command,
          commit,
          result: null,
          isSentBack: false,
          from: at,
          to: now,
          isOpen: true,
          messages: [],
        };
        checks.set(checkId, check);
        segments.push(check);
        break;
      }
      case "check.finished": {
        const { checkId, result, durationMs } = event.payload;
        const check = checks.get(checkId);
        if (!check) break;
        Object.assign(check, { to: at, isOpen: false, result });
        worked.set(checkId, durationMs);
        break;
      }
    }
  }

  // Not by time, because two things can happen in one millisecond.
  for (const { attemptId, afterSeq, part, at, text } of texts) {
    const id = `${String(afterSeq)}-${String(part)}`;
    const item: AttemptItem = { kind: "text", id, at: Date.parse(at), text };
    places.set(item, [afterSeq, part]);
    attempts.get(attemptId)?.items.push(item);
  }
  for (const attempt of attempts.values()) {
    attempt.items.sort((a, b) => {
      const [[seqA, partA] = [0, 0], [seqB, partB] = [0, 0]] = [places.get(a), places.get(b)];
      return seqA - seqB || partA - partB;
    });
    attempt.items = joinTexts(attempt.items);
  }

  let estimateMicroUsd = 0;
  for (const attempt of attempts.values()) {
    for (const item of attempt.items) {
      if (item.kind !== "lookup") continue;
      const { result, at } = item;
      // Without a result by now, nobody will say what it cost, and what was held for it counts.
      const isLost = !result && (!attempt.isOpen || now - at >= MAX_LOOKUP_MS);
      if (isLost) item.estimateMicroUsd = LOOKUP_COST.held;
      else if (result && "isEstimate" in result) item.estimateMicroUsd = result.microUsd;
      estimateMicroUsd += item.estimateMicroUsd ?? 0;
    }
  }

  // Like the limit, this leaves out drafting the brief.
  const workedMs = segments
    .filter((segment) => segment.kind !== "wait")
    .filter((segment) => segment.kind === "check" || segment.phase !== "brief")
    .reduce((sum, { id, from, to }) => sum + (worked.get(id) ?? to - from), 0);

  if (!state) throw new Error("A run has at least one event");
  return {
    title,
    given: { inputs: first.payload.inputs, at: Date.parse(first.at) },
    repoId: first.payload.repoId,
    status: state.status,
    requested: "requested" in state ? state.requested : null,
    briefVersion,
    segments,
    files: [...files].map(([path, change]) => ({ path, change })),
    usage: {
      spentMicroUsd: reported() + unreported,
      estimateMicroUsd,
      workedMs,
      sandboxes,
      limits,
    },
    pause,
    pullRequest,
  };
}

/** A run that can still be paused, stopped or steered into doing something else. */
export const isActive = (status: RunStatus): status is ActiveStatus =>
  status === "drafting" || status === "running" || status === "checking";

/**
 * Whether a person can send the agent a message: now, maybe later, or not any more. It can be later
 * during the checks, because the work may be sent back to the agent.
 */
export function messagingOf({ status, requested }: RunView): "open" | "later" | "over" {
  if (requested === "stop") return "over";
  if (status === "running" || status === "paused") return "open";
  return status === "checking" ? "later" : "over";
}

/** Whether an agent has started on the work that the brief describes. */
export const hasBegun = (view: RunView): boolean =>
  view.segments.some((segment) => segment.kind === "attempt" && segment.phase !== "brief");

/** The agent that is changing the app right now. */
export function workingAgent(view: RunView): string | null {
  const last = view.segments.at(-1);
  const isWorking = last?.kind === "attempt" && last.isOpen && last.role !== "brief-writer";
  return isWorking ? last.id : null;
}
