import {
  applyRunEvent,
  type ActiveStatus,
  type AgentTextChunk,
  type Limits,
  type NewRunEvent,
  type RunEvent,
  type RunState,
} from "@artisan/core";
import type { Recording } from "@artisan/runner";

import { CommandRefusedError, type RunCommand, type RunFeed, type RunSource } from "./source.ts";
import { buildRunView, isActive, type Usage } from "./view.ts";
import { needsOf, whyLimited } from "./words.ts";

type Item = { at: number; order: number } & (
  { event: RunEvent } | { attemptId: string; text: string }
);
type EventOf<T extends RunEvent["type"]> = Extract<NewRunEvent, { type: T }>;

/** How often the clock moves. */
const TICK_MS = 100;
/** How long the agent takes to stop, or to get a message, on the recording's clock. */
const REACTION_MS = 1000;
/** A recorded wait for approval is shortened to this, because the viewer cannot do anything. */
const WAIT_MS = 2000;

const user = { kind: "user", id: "you" } as const;
const system = { kind: "system", id: "player" } as const;

const itemsOf = (recording: Recording): Item[] => {
  const starts = new Map(
    recording.run.flatMap((event) =>
      event.type === "attempt.started" ? [[event.attemptId, Date.parse(event.at)] as const] : [],
    ),
  );
  const events = recording.run.map((event) => ({ at: Date.parse(event.at), order: 1, event }));
  const texts = recording.attempts.flatMap(({ attemptId, timeline }) =>
    timeline.flatMap(({ atMs, event }) =>
      event.type === "text"
        ? [{ at: (starts.get(attemptId) ?? 0) + atMs, order: 0, attemptId, text: event.text }]
        : [],
    ),
  );
  // Sorting keeps the log's own order for events at the same moment.
  return [...texts, ...events].sort((a, b) => a.at - b.at || a.order - b.order);
};

/**
 * Plays a recorded run as if it were live, and does what the person asks. Pausing or stopping ends
 * the agent first, as the real workflow does. Resuming starts a new attempt that plays the rest.
 * Everything it adds is a legal run event, so the screen cannot tell it from a real run.
 */
export class RecordingPlayer implements RunSource {
  readonly takesApproval = false;

  readonly #items: Item[];
  readonly #speed: number;
  readonly #listeners = new Set<() => void>();
  #timer: ReturnType<typeof setInterval> | undefined;
  #tickedAt = 0;

  #feed: RunFeed;
  #events: RunEvent[] = [];
  #texts: AgentTextChunk[] = [];
  #state: RunState | null = null;
  #next = 0;
  #clock = 0;
  /** How much later than in the recording things now happen. */
  #shift = 0;
  #rate = 1;
  /** When the agent will have ended, after a pause or stop was asked for. */
  #endsAt: number | null = null;
  #keys = new Set<string>();
  #undelivered: { messageId: string; at: number }[] = [];

  #limits: Limits | null = null;
  #attempt: EventOf<"attempt.started"> | null = null;
  #check: { event: EventOf<"check.started">; at: number } | null = null;
  #sandboxes = new Map<string, EventOf<"sandbox.created">>();
  #actions = new Set<string>();
  /** Work that a pause cut off, to start again on resuming. */
  #cutOff: {
    attempt: EventOf<"attempt.started"> | null;
    check: EventOf<"check.started"> | null;
    sandboxes: EventOf<"sandbox.created">[];
  } | null = null;
  /** Recorded ids, and the ids of the work that took their place. */
  #renamed = new Map<string, string>();
  #costs = new Map<string, number>();
  /** What the attempts before this one spent, in the recording's own running total. */
  #costBefore = new Map<string, number>();
  #restarts = 0;

  constructor(recording: Recording, options: { speed?: number } = {}) {
    this.#items = itemsOf(recording);
    this.#speed = options.speed ?? 1;
    this.#feed = { events: [], texts: [], now: 0, isConnected: true };
    this.restart();
  }

  getFeed(): RunFeed {
    return this.#feed;
  }

  subscribe(onChange: () => void): () => void {
    this.#listeners.add(onChange);
    this.#run();
    return () => {
      this.#listeners.delete(onChange);
      if (this.#listeners.size === 0) this.#halt();
    };
  }

  /** Plays the recording again from the start. */
  restart(): void {
    this.#events = [];
    this.#texts = [];
    this.#state = null;
    this.#next = 0;
    this.#clock = this.#items[0]?.at ?? 0;
    this.#shift = 0;
    this.#rate = 1;
    this.#endsAt = null;
    this.#keys.clear();
    this.#undelivered = [];
    this.#limits = null;
    this.#attempt = null;
    this.#check = null;
    this.#sandboxes.clear();
    this.#actions.clear();
    this.#cutOff = null;
    this.#renamed.clear();
    this.#costs.clear();
    this.#costBefore.clear();
    this.#restarts = 0;
    this.#advance(0);
    if (this.#listeners.size > 0) this.#run();
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- Refusals must reject, not throw.
  async send(command: RunCommand): Promise<void> {
    const key = command.type === "steer" ? command.messageId : command.key;
    if (this.#keys.has(key)) return;
    this.#obey(command);
    this.#keys.add(key);
    this.#publish();
    this.#run();
  }

  #obey(command: RunCommand): void {
    const state = this.#state;
    if (!state || this.#isOver) throw new CommandRefusedError("This run has ended.");
    const isPlayedOut = this.#next >= this.#items.length;

    switch (command.type) {
      case "approve":
      case "edit_brief":
        // A recording has no brief to show, and its approval plays by itself.
        throw new CommandRefusedError("A recorded brief is approved by itself.");

      case "change_month_limit":
        throw new CommandRefusedError("A recorded run has no monthly limit.");

      case "steer":
        if (state.status !== "running" && state.status !== "paused") {
          throw new CommandRefusedError("The agent can’t get a message right now.");
        }
        if (!this.#attempt && !this.#cutOff?.attempt && !this.#hasAgentAhead) {
          throw new CommandRefusedError("No agent works after this point in the recording.");
        }
        // Without an element, because a recording has no preview to write on.
        this.#record({
          ...this.#inAttempt(),
          type: "steer.sent",
          actor: user,
          payload: { messageId: command.messageId, text: command.text },
        });
        this.#undelivered.push({ messageId: command.messageId, at: this.#clock + REACTION_MS });
        return;

      case "pause":
        if (!("requested" in state) || state.requested) {
          throw new CommandRefusedError("There’s nothing to pause right now.");
        }
        this.#record({ type: "run.pause_requested", actor: user, payload: {} });
        this.#endsAt = this.#clock + REACTION_MS;
        return;

      case "stop":
        if ("requested" in state) {
          if (state.requested === "stop") return;
          this.#record({ type: "run.stop_requested", actor: user, payload: {} });
          this.#endsAt ??= this.#clock + REACTION_MS;
        } else {
          this.#record({ type: "run.stopped", actor: user, payload: {} });
        }
        return;

      case "change_limits":
      case "resume":
        if (state.status === "paused" && isPlayedOut) {
          throw new CommandRefusedError(
            "The recording ends here, so there’s nothing more to play.",
          );
        }
        if (command.type === "change_limits") {
          this.#record({
            type: "run.limits_changed",
            actor: user,
            payload: { limits: command.limits },
          });
        } else if (state.status === "paused") {
          this.#resume(state.resumeTo);
        } else {
          throw new CommandRefusedError("The run isn’t paused.");
        }
    }
  }

  get #hasAgentAhead(): boolean {
    return this.#items
      .slice(this.#next)
      .some((item) => "event" in item && item.event.type === "attempt.started");
  }

  get #isOver(): boolean {
    return this.#state?.status === "stopped" || this.#state?.status === "pull_request_open";
  }

  #run(): void {
    if (this.#timer !== undefined || this.#isOver) return;
    this.#tickedAt = Date.now();
    this.#timer = setInterval(() => {
      const now = Date.now();
      const passed = now - this.#tickedAt;
      this.#tickedAt = now;
      this.#advance(passed * this.#speed);
    }, TICK_MS);
  }

  #halt(): void {
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  /** Moves the clock, and everything that is due by then, in order. */
  #advance(ms: number): void {
    let left = ms;
    for (;;) {
      const due = this.#nextDue();
      // Worked out each time, because what happens can change the rate.
      const wait = due ? Math.max(0, due.at - this.#clock) / this.#rate : Infinity;
      if (!due || wait > left) break;
      left -= wait;
      this.#clock = Math.max(this.#clock, due.at);
      due.happen();
    }
    if (!this.#isOver) this.#clock += left * this.#rate;
    this.#publish();
    if (this.#isOver) this.#halt();
  }

  #nextDue(): { at: number; happen: () => void } | null {
    if (this.#endsAt !== null) return { at: this.#endsAt, happen: this.#endWork };
    if (
      this.#state &&
      !isActive(this.#state.status) &&
      this.#state.status !== "awaiting_approval"
    ) {
      return null;
    }
    const [message] = this.#undelivered;
    const item = this.#items[this.#next];
    const itemAt = item ? item.at + this.#shift : Infinity;
    // An agent reads what it was sent before it finishes.
    const isLastChance = item && "event" in item && item.event.type === "attempt.finished";
    if (message && this.#attempt && (message.at <= itemAt || isLastChance)) {
      return { at: Math.min(message.at, itemAt), happen: this.#deliver };
    }
    return item ? { at: itemAt, happen: this.#playItem } : null;
  }

  readonly #deliver = () => {
    const message = this.#undelivered.shift();
    if (!message || !this.#attempt) return;
    this.#record({
      ...(this.#attempt.taskId === undefined ? {} : { taskId: this.#attempt.taskId }),
      attemptId: this.#attempt.attemptId,
      type: "steer.delivered",
      actor: system,
      payload: { messageId: message.messageId },
    });
  };

  readonly #playItem = () => {
    const item = this.#items[this.#next];
    if (!item) return;
    if (
      "event" in item &&
      item.event.type === "sandbox.created" &&
      this.#pauseIfLimited(item.event)
    ) {
      return;
    }
    this.#next += 1;
    if ("event" in item) {
      const event = this.#adapt(item.event);
      if (event) this.#record(event);
      return;
    }
    const attemptId = this.#rename(item.attemptId);
    // Words from before a pause belong to an agent that has ended.
    if (this.#attempt?.attemptId !== attemptId) return;
    const afterSeq = this.#events.length;
    const part = this.#texts.filter((text) => text.afterSeq === afterSeq).length + 1;
    this.#texts = [
      ...this.#texts,
      { attemptId, afterSeq, part, at: new Date(this.#clock).toISOString(), text: item.text },
    ];
  };

  get #usage(): Usage {
    return buildRunView(this.#events, [], this.#clock).usage;
  }

  /** Work starts with its sandbox, so that is where the real workflow would stop it too. */
  #pauseIfLimited({ payload }: { payload: EventOf<"sandbox.created">["payload"] }): boolean {
    const work = payload.purpose === "agent" ? "agent" : "check";
    const explanation = whyLimited(this.#usage, needsOf(work));
    const status = this.#state?.status;
    if (explanation === null || !status || !isActive(status)) return false;
    this.#record({
      type: "run.paused",
      actor: system,
      payload: { reason: "run_limit", explanation, resumeTo: status },
    });
    return true;
  }

  /** Whether the work a sandbox was made for has yet to start. */
  #isWaitedFor(sandboxId: string): boolean {
    for (const item of this.#items.slice(this.#next)) {
      if (!("event" in item)) continue;
      const { type, payload } = item.event;
      if (type === "attempt.started" || type === "check.started") return true;
      if (type === "sandbox.ended" && this.#rename(payload.sandboxId) === sandboxId) return false;
    }
    return false;
  }

  #rename(id: string): string {
    return this.#renamed.get(id) ?? id;
  }

  /** Fits a recorded event to the work that is under way now, or drops one about work that ended. */
  #adapt(recorded: RunEvent): NewRunEvent | null {
    const event = structuredClone(recorded);
    if (event.attemptId !== undefined) {
      const attemptId = this.#rename(event.attemptId);
      if (event.actor.id === event.attemptId) event.actor.id = attemptId;
      event.attemptId = attemptId;
    }
    switch (event.type) {
      case "agent.action_finished":
        return this.#actions.has(event.payload.actionId) ? event : null;
      case "sandbox.ended":
        event.payload.sandboxId = this.#rename(event.payload.sandboxId);
        return this.#sandboxes.has(event.payload.sandboxId) ? event : null;
      case "check.finished":
      case "run.sent_back":
        event.payload.checkId = this.#rename(event.payload.checkId);
        return event;
      case "spend.recorded":
        event.payload.totalMicroUsd -= this.#costBefore.get(event.attemptId) ?? 0;
        return event;
      case "run.paused":
        if (this.#limits && event.payload.reason === "run_limit") {
          event.payload.explanation =
            whyLimited(this.#usage, needsOf("agent")) ??
            "The recorded run reached its limit here, so there is nothing more to play.";
        }
        return event;
      case "run.approved":
        // A limit the person set is newer than the recorded approval.
        if (this.#limits) event.payload.limits = this.#limits;
        return event;
      default:
        return event;
    }
  }

  #inAttempt(): { attemptId?: string; taskId?: string } {
    const attempt = this.#attempt;
    if (!attempt) return {};
    const { attemptId, taskId } = attempt;
    return { attemptId, ...(taskId === undefined ? {} : { taskId }) };
  }

  #record(body: Omit<NewRunEvent, "runId" | "version"> | NewRunEvent): void {
    const first = this.#items.find((item) => "event" in item);
    const runId = first && "event" in first ? first.event.runId : "recorded";
    const event = { runId, version: 1, ...body } as NewRunEvent;
    this.#state = applyRunEvent(this.#state, event);
    this.#events = [
      ...this.#events,
      // Last, so that a recorded number or time never wins.
      { ...event, seq: this.#events.length + 1, at: new Date(this.#clock).toISOString() },
    ];

    switch (event.type) {
      case "run.brief_ready": {
        const item = this.#items[this.#next];
        const gap = item ? item.at + this.#shift - this.#clock : 0;
        this.#rate = Math.max(1, gap / WAIT_MS);
        break;
      }
      case "run.approved":
        this.#rate = 1;
        break;
      case "run.limits_changed":
        this.#limits = event.payload.limits;
        break;
      case "sandbox.created":
        this.#sandboxes.set(event.payload.sandboxId, event);
        break;
      case "sandbox.ended":
        this.#sandboxes.delete(event.payload.sandboxId);
        break;
      case "attempt.started":
        this.#attempt = event;
        this.#actions.clear();
        break;
      case "attempt.finished":
        this.#attempt = null;
        break;
      case "agent.action_started":
        this.#actions.add(event.payload.actionId);
        break;
      case "spend.recorded":
        this.#costs.set(event.attemptId, event.payload.totalMicroUsd);
        break;
      case "check.started":
        this.#check = { event, at: this.#clock };
        break;
      case "check.finished":
        this.#check = null;
        break;
    }
  }

  /** Ends what is under way, and only then records the pause or stop. */
  readonly #endWork = () => {
    this.#endsAt = null;
    const state = this.#state;
    if (!state || !("requested" in state)) return;

    this.#cutOff = {
      attempt: this.#attempt,
      check: this.#check?.event ?? null,
      sandboxes: [...this.#sandboxes.values()].filter(
        ({ payload }) => this.#attempt ?? this.#check ?? this.#isWaitedFor(payload.sandboxId),
      ),
    };
    if (this.#attempt) {
      this.#record({
        ...this.#inAttempt(),
        type: "attempt.finished",
        actor: system,
        payload: { outcome: "interrupted" },
      });
    }
    if (this.#check) {
      const { event, at } = this.#check;
      this.#record({
        ...(event.taskId === undefined ? {} : { taskId: event.taskId }),
        type: "check.finished",
        actor: system,
        payload: {
          checkId: event.payload.checkId,
          result: "could_not_run",
          exitCode: null,
          durationMs: this.#clock - at,
        },
      });
    }
    for (const sandboxId of [...this.#sandboxes.keys()]) {
      this.#record({
        type: "sandbox.ended",
        actor: system,
        payload: { sandboxId, reason: "finished" },
      });
    }
    if (state.requested === "stop") {
      this.#record({ type: "run.stopped", actor: user, payload: {} });
    } else {
      this.#record({
        type: "run.paused",
        actor: user,
        payload: {
          reason: "requested",
          explanation: "You paused this run.",
          resumeTo: state.status,
        },
      });
    }
  };

  #resume(to: ActiveStatus): void {
    this.#record({ type: "run.resumed", actor: user, payload: { to } });
    const item = this.#items[this.#next];
    if (item) this.#shift = this.#clock + REACTION_MS - item.at;

    const cutOff = this.#cutOff;
    if (!cutOff || cutOff.sandboxes.some((sandbox) => this.#pauseIfLimited(sandbox))) return;
    this.#cutOff = null;
    this.#restarts += 1;
    const renew = (id: string) => {
      const recorded = [...this.#renamed].find(([, now]) => now === id)?.[0] ?? id;
      const renewed = `${recorded}-again-${String(this.#restarts)}`;
      this.#renamed.set(recorded, renewed);
      return renewed;
    };
    for (const sandbox of cutOff.sandboxes) {
      const sandboxId = renew(sandbox.payload.sandboxId);
      this.#record({ ...sandbox, payload: { ...sandbox.payload, sandboxId } });
    }
    if (cutOff.attempt) {
      const { attemptId } = cutOff.attempt;
      const renewed = renew(attemptId);
      const before = (this.#costBefore.get(attemptId) ?? 0) + (this.#costs.get(attemptId) ?? 0);
      this.#costBefore.set(renewed, before);
      this.#record({ ...cutOff.attempt, attemptId: renewed });
    }
    if (cutOff.check) {
      const checkId = renew(cutOff.check.payload.checkId);
      this.#record({ ...cutOff.check, payload: { ...cutOff.check.payload, checkId } });
    }
  }

  #publish(): void {
    this.#feed = {
      events: this.#events,
      texts: this.#texts,
      now: this.#clock,
      isConnected: true,
    };
    for (const listener of this.#listeners) listener();
  }
}
