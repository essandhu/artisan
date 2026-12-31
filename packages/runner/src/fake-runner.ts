import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";

import type {
  AgentEvent,
  AgentRef,
  AgentRunner,
  AgentWork,
  SteerMessage,
  StopReason,
} from "@artisan/core";

import type { RecordedAttempt } from "./recording.ts";

/** `normal` keeps the recorded times. `full` leaves out the waiting. */
export type PlaybackSpeed = "normal" | "full";

/**
 * Plays recorded attempts instead of running a model. Each new start plays the next attempt that
 * was recorded for its role. It never touches the sandbox.
 *
 * Steering, stopping and limits act on the agent as they would on a real one, so its events can
 * differ from the recording. Messages steered in the recording are left out.
 */
export class FakeAgentRunner implements AgentRunner {
  readonly #unplayed: RecordedAttempt[];
  readonly #speed: PlaybackSpeed;
  /** By idempotency key. */
  readonly #started = new Map<string, AgentRef>();
  readonly #agents = new Map<string, FakeAgent>();

  constructor(attempts: RecordedAttempt[], options: { speed: PlaybackSpeed }) {
    this.#unplayed = [...attempts];
    this.#speed = options.speed;
  }

  start(work: AgentWork): Promise<AgentRef> {
    return later(() => {
      const existing = this.#started.get(work.idempotencyKey);
      if (existing) return { ...existing };

      const next = this.#unplayed.findIndex((attempt) => attempt.role === work.role);
      const [attempt] = next === -1 ? [] : this.#unplayed.splice(next, 1);
      if (!attempt) throw new Error(`The recording has no ${work.role} attempt left`);

      const ref = { runner: "fake", id: randomUUID() };
      this.#agents.set(ref.id, new FakeAgent(attempt, work.limits, this.#speed));
      this.#started.set(work.idempotencyKey, ref);
      return { ...ref };
    });
  }

  find(idempotencyKey: string): Promise<AgentRef | null> {
    return later(() => {
      const existing = this.#started.get(idempotencyKey);
      return existing ? { ...existing } : null;
    });
  }

  async *events(ref: AgentRef, afterSeq: number): AsyncGenerator<AgentEvent> {
    yield* this.#find(ref).read(afterSeq);
  }

  /** A message to an agent that has finished is dropped, so no `steer_received` follows. */
  steer(ref: AgentRef, message: SteerMessage): Promise<void> {
    return later(() => {
      this.#find(ref).steer(message.id);
    });
  }

  stop(ref: AgentRef, reason: StopReason): Promise<void> {
    return later(() => {
      this.#find(ref).finish(reason === "limit_reached" ? "limit_reached" : "interrupted");
    });
  }

  #find(ref: AgentRef): FakeAgent {
    const agent = this.#agents.get(ref.id);
    if (!agent) throw new Error(`There is no fake agent ${ref.id}`);
    return agent;
  }
}

/** Turns what the work throws into a rejection. */
const later = <T>(work: () => T): Promise<T> => Promise.resolve().then(work);

/** Ends early when aborted. Uses the global timer, which tests can replace with a fake clock. */
const wait = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });

type WithoutSeq<E> = E extends AgentEvent ? Omit<E, "seq"> : never;

class FakeAgent {
  readonly #events: AgentEvent[] = [];
  readonly #steered = new Set<string>();
  readonly #finished = new AbortController();
  readonly #attempt: RecordedAttempt;
  #changed = Promise.withResolvers<undefined>();

  constructor(attempt: RecordedAttempt, limits: AgentWork["limits"], speed: PlaybackSpeed) {
    this.#attempt = attempt;
    void this.#play(limits, speed);
  }

  async *read(afterSeq: number): AsyncGenerator<AgentEvent> {
    let next = afterSeq;
    for (;;) {
      // Taken before looking, so that an event added while the reader is busy is not missed.
      const changed = this.#changed.promise;
      for (let event = this.#events[next]; event; event = this.#events[next]) {
        next = event.seq;
        yield event;
      }
      if (this.#finished.signal.aborted) return;
      await changed;
    }
  }

  steer(messageId: string): void {
    if (this.#steered.has(messageId)) return;
    this.#steered.add(messageId);
    this.#add({ type: "steer_received", messageId });
  }

  /** Ends the agent early. It still saves the transcript that the recording ends with. */
  finish(outcome: "interrupted" | "limit_reached"): void {
    const last = this.#attempt.timeline.at(-1)?.event;
    const transcript = last?.type === "finished" ? last.transcript : undefined;
    this.#add({ type: "finished", outcome, ...(transcript && { transcript }) });
  }

  async #play(limits: AgentWork["limits"], speed: PlaybackSpeed) {
    const { signal } = this.#finished;
    const timeLimit = limits.minutes * 60_000;
    let now = 0;

    for (const { atMs, event } of this.#attempt.timeline) {
      const until = Math.min(atMs, timeLimit);
      if (speed === "full") await setImmediate();
      else if (until > now) await wait(until - now, signal);
      now = until;

      if (signal.aborted) return;
      if (atMs > timeLimit) {
        this.finish("limit_reached");
        return;
      }
      if (event.type !== "steer_received") this.#add(event);
      if (event.type === "usage" && event.totalMicroUsd >= limits.microUsd) {
        this.finish("limit_reached");
        return;
      }
    }
  }

  /** Adds an event to the stream, unless the agent has finished. */
  #add(event: WithoutSeq<AgentEvent>) {
    if (this.#finished.signal.aborted) return;
    this.#events.push({ ...event, seq: this.#events.length + 1 });
    if (event.type === "finished") this.#finished.abort();
    this.#changed.resolve(undefined);
    this.#changed = Promise.withResolvers();
  }
}
