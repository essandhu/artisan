import {
  removeSecrets,
  type AgentEvent,
  type AgentRef,
  type AgentRole,
  type AgentRunner,
  type AgentWork,
  type RunEvent,
  type SandboxRef,
  type SteerMessage,
  type StopReason,
} from "@artisan/core";

import { recordingSchema, type RecordedAttempt, type Recording } from "./recording.ts";

type Timed = RecordedAttempt["timeline"][number];
interface Heard {
  /** The run and the attempt. Each run counts its attempts from one. */
  key: string;
  role: AgentRole;
  events: Timed[];
}

/** Text that arrives in less time than this is kept as one piece, as nobody could tell. */
const MERGE_MS = 250;
const MAX_TEXT = 20_000;

/** Passes everything on to another runner, and notes what each agent reports and when. */
export class RecordingRunner implements AgentRunner {
  readonly #runner: AgentRunner;
  /** By the id of each agent's reference. Times are since 1970. */
  readonly #heard = new Map<string, Heard>();

  constructor(runner: AgentRunner) {
    this.#runner = runner;
  }

  async start(work: AgentWork, sandbox: SandboxRef): Promise<AgentRef> {
    const ref = await this.#runner.start(work, sandbox);
    if (!this.#heard.has(ref.id)) {
      this.#heard.set(ref.id, { key: work.idempotencyKey, role: work.role, events: [] });
    }
    return ref;
  }

  find(key: string, sandbox: SandboxRef): Promise<AgentRef | null> {
    return this.#runner.find(key, sandbox);
  }

  async *events(ref: AgentRef, afterSeq: number): AsyncGenerator<AgentEvent> {
    const events = this.#heard.get(ref.id)?.events;
    for await (const event of this.#runner.events(ref, afterSeq)) {
      // One that is read again keeps its first time.
      if (event.seq === (events?.length ?? NaN) + 1) events?.push({ atMs: Date.now(), event });
      yield event;
    }
  }

  steer(ref: AgentRef, message: SteerMessage): Promise<void> {
    return this.#runner.steer(ref, message);
  }

  stop(ref: AgentRef, reason: StopReason): Promise<void> {
    return this.#runner.stop(ref, reason);
  }

  /** Makes a recording of a run that has ended, or null if no agent did. Look for private content in it before it is shared. */
  recordingOf(title: string, run: RunEvent[]): Recording | null {
    const attempts = run
      .filter((event) => event.type === "attempt.started")
      .flatMap(({ runId, attemptId, at }) => {
        const heard = [...this.#heard.values()].find(({ key }) => key === `${runId}/${attemptId}`);
        if (heard?.events.at(-1)?.event.type !== "finished") return [];
        const own = run.filter((event) => event.attemptId === attemptId);
        const timeline = toTimeline(heard, own, Date.parse(at));
        return [{ attemptId, role: heard.role, timeline }];
      });
    if (attempts.length === 0) return null;
    return recordingSchema.parse({ version: 1, title, run, attempts });
  }
}

/** What an agent says it spent is replaced by what the harness measured, as in the run's log. */
function toTimeline({ events }: Heard, log: RunEvent[], startedAt: number): Timed[] {
  const last = events.at(-1);
  const spending = log.flatMap((event): Timed[] => {
    if (event.type !== "spend.recorded") return [];
    const { totalMicroUsd, tokens } = event.payload;
    // The last of it is measured once the agent has ended.
    const atMs = Math.min(Date.parse(event.at), last?.atMs ?? Infinity);
    return [{ atMs, event: { type: "usage", seq: 1, totalMicroUsd, tokens } }];
  });
  const rest = events.filter(({ event }) => event.type !== "usage" && event.type !== "finished");
  const all = [...mergeText(rest), ...spending].sort((a, b) => a.atMs - b.atMs);
  return [...all, ...(last ? [last] : [])].map(({ atMs, event }, i) => ({
    atMs: Math.max(0, atMs - startedAt),
    event: { ...event, seq: i + 1 },
  }));
}

function mergeText(events: Timed[]): Timed[] {
  const merged: Timed[] = [];
  for (const { atMs, event } of events) {
    const before = merged.at(-1);
    if (
      event.type === "text" &&
      before?.event.type === "text" &&
      atMs - before.atMs < MERGE_MS &&
      before.event.text.length + event.text.length <= MAX_TEXT
    ) {
      before.event = { ...before.event, text: before.event.text + event.text };
    } else {
      merged.push({ atMs, event });
    }
  }
  return merged;
}

const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}/gi;
/** Reserved for examples, so these belong to nobody. */
const NOT_PRIVATE = /@(?:[\w-]+\.)*(?:example\.(?:com|org|net)|invalid|test)$|^noreply@/i;

/**
 * Lists what may be private in a recording: secrets, email addresses, and any of `own`, such as the
 * name of this computer's user. It knows no other names, so a person still has to read it all.
 */
export function findPrivate({ title, run, attempts }: Recording, own: string[]): string[] {
  const texts = [title, ...stringsIn(run)];
  for (const { timeline } of attempts) {
    // Put together first, because a piece of text can end in the middle of a word.
    texts.push(timeline.map(({ event }) => textOrEnd(event)).join(""));
    texts.push(...stringsIn(timeline.filter(({ event }) => event.type !== "text")));
  }
  const found = new Set<string>();
  for (const text of texts) {
    if (removeSecrets(text) !== text) found.add("a secret, which is not shown here");
    for (const [email] of text.matchAll(EMAIL)) {
      if (!NOT_PRIVATE.test(email)) found.add(`the address ${email}`);
    }
    for (const word of own) {
      if (word.length > 2 && text.toLowerCase().includes(word.toLowerCase())) found.add(word);
    }
  }
  return [...found];
}

/** Only these end what an agent writes. The others can come in the middle of a word. */
const textOrEnd = (event: AgentEvent): string =>
  event.type === "text"
    ? event.text
    : event.type === "action_started" || event.type === "finished"
      ? "\n"
      : "";

function stringsIn(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value !== "object" || value === null) return [];
  return Object.values(value).flatMap(stringsIn);
}
