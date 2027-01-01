import type {
  AgentTextChunk,
  ApiAddresses,
  Commands,
  MonthBudget,
  PreviewState,
  RunCommandName,
  RunEvent,
} from "@artisan/core";

import { readMonth } from "../runs/runs-api.ts";
import {
  CommandRefusedError,
  type BriefVersion,
  type RunCommand,
  type RunFeed,
  type RunSource,
} from "./source.ts";

/** How often the clock moves. The screen shows whole seconds. */
const TICK_MS = 1000;
/** Everything that arrives within this time is shown at once, because a long run arrives in one go. */
const GATHER_MS = 50;
/** Longer than this without an answer counts as not connected. */
const SLOW_MS = 3000;
/** The server sends something at least every 15 seconds, so this much silence is a dead connection. */
const SILENCE_MS = 40_000;
const RETRY_MS = 1000;
const MAX_RETRY_MS = 5000;
const COMMAND_MS = 30_000;

type Position = [seq: number, part: number];

/**
 * A run on the control plane. It reads the event stream with `fetch`, because an `EventSource` does
 * not say why it was refused, and may then give up for good.
 *
 * A browser opens at most six connections to one address, across all tabs. So a page that nobody can
 * see lets go of its stream, and goes on from the same place once it is looked at again.
 */
export class ApiRun implements RunSource {
  readonly takesApproval = true;

  readonly #api: ApiAddresses;
  readonly #commands: string;
  readonly #stream: string;
  readonly #listeners = new Set<() => void>();
  readonly #events: RunEvent[] = [];
  readonly #texts: AgentTextChunk[] = [];
  #feed: RunFeed = { events: [], texts: [], now: 0, isConnected: true };
  /** The last thing received. The stream continues after it. */
  #position: Position = [0, 0];
  #isConnected = true;
  #isMissing = false;
  /** Whether the server said that nothing more will come. */
  #isComplete = false;
  #following: AbortController | undefined;
  #ticking: ReturnType<typeof setInterval> | undefined;
  #publishing: ReturnType<typeof setTimeout> | undefined;

  constructor(runId: string, api: ApiAddresses) {
    const path = `/runs/${encodeURIComponent(runId)}`;
    this.#api = api;
    this.#commands = `${api.url}${path}`;
    this.#stream = `${api.eventsUrl}${path}/events`;
  }

  getFeed(): RunFeed {
    return this.#feed;
  }

  /** Whether the control plane has no such run. */
  get isMissing(): boolean {
    return this.#isMissing;
  }

  subscribe(onChange: () => void): () => void {
    if (this.#listeners.size === 0) {
      document.addEventListener("visibilitychange", this.#followIfSeen);
    }
    this.#listeners.add(onChange);
    this.#followIfSeen();
    return () => {
      this.#listeners.delete(onChange);
      if (this.#listeners.size > 0) return;
      document.removeEventListener("visibilitychange", this.#followIfSeen);
      this.#followIfSeen();
    };
  }

  async send(command: RunCommand): Promise<void> {
    const isOfMonth = command.type === "change_month_limit";
    const { name, body } = isOfMonth
      ? { name: "month-limit", body: { microUsd: command.microUsd } }
      : toRequest(command);
    const response = await fetch(`${isOfMonth ? this.#api.url : this.#commands}/${name}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": command.type === "steer" ? command.messageId : command.key,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(COMMAND_MS),
    });
    if (response.ok) return;
    const { error } = (await response.json()) as { error: { code: string; message: string } };
    const reason = this.#isOver ? "This run has ended." : whyRefused(command, error.code);
    if (reason !== null) throw new CommandRefusedError(reason);
    throw new Error(error.message);
  }

  async readBrief(): Promise<BriefVersion> {
    const response = await fetch(`${this.#commands}/brief`, {
      cache: "no-store",
      signal: AbortSignal.timeout(COMMAND_MS),
    });
    if (response.ok) return (await response.json()) as BriefVersion;
    const { error } = (await response.json()) as { error: { code: string; message: string } };
    if (error.code === "old_brief") throw new CommandRefusedError(OLD_BRIEF);
    throw new Error(error.message);
  }

  readMonth(): Promise<MonthBudget> {
    return readMonth(this.#api);
  }

  uploadUrl(id: string): string {
    return `${this.#commands}/uploads/${encodeURIComponent(id)}`;
  }

  async openPreview(): Promise<PreviewState> {
    const response = await fetch(`${this.#commands}/preview`, {
      method: "POST",
      signal: AbortSignal.timeout(COMMAND_MS),
    });
    if (!response.ok) throw new Error(`The preview answered ${String(response.status)}`);
    return (await response.json()) as PreviewState;
  }

  get #isOver(): boolean {
    return this.#events.some(
      ({ type }) => type === "run.stopped" || type === "run.pull_request_opened",
    );
  }

  readonly #followIfSeen = () => {
    const isSeen = this.#listeners.size > 0 && document.visibilityState !== "hidden";
    if (isSeen === (this.#following !== undefined)) return;
    if (isSeen) {
      this.#following = new AbortController();
      void this.#follow(this.#following.signal);
      this.#ticking = setInterval(() => {
        // While nothing is heard of the run, its clock must not suggest that it goes on.
        if (this.#isConnected && !this.#isOver && !this.#isMissing) this.#publish();
      }, TICK_MS);
    } else {
      this.#following?.abort();
      this.#following = undefined;
      clearInterval(this.#ticking);
    }
  };

  /** Keeps connecting until the server says that there is nothing more to come. */
  async #follow(signal: AbortSignal): Promise<void> {
    let failures = 0;
    const isLetGo = () => signal.aborted;
    while (!isLetGo() && !this.#isComplete && !this.#isMissing) {
      const connection = new AbortController();
      const giveUp = () => {
        connection.abort();
      };
      signal.addEventListener("abort", giveUp);
      const slow = setTimeout(() => {
        this.#setConnected(false);
      }, SLOW_MS);
      let silence = setTimeout(giveUp, SILENCE_MS);
      try {
        const [seq, part] = this.#position;
        const response = await fetch(`${this.#stream}?after=${String(seq)}-${String(part)}`, {
          signal: connection.signal,
          cache: "no-store",
        });
        clearTimeout(slow);
        if (response.status === 204) this.#isComplete = true;
        else if (response.status === 400 || response.status === 404) this.#isMissing = true;
        else if (!response.ok || !response.body) {
          throw new Error(`The stream answered ${String(response.status)}`);
        }
        this.#setConnected(true);
        this.#publishSoon();
        if (this.#isComplete || this.#isMissing || !response.body) return;

        const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
        let unread = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          failures = 0;
          clearTimeout(silence);
          silence = setTimeout(giveUp, SILENCE_MS);
          const messages = (unread + value).split("\n\n");
          // The last one is not whole yet. If the connection drops, it is sent again.
          unread = messages.pop() ?? "";
          for (const message of messages) this.#receive(message);
        }
      } catch {
        // Whatever went wrong, the way on is to connect again.
      } finally {
        clearTimeout(slow);
        clearTimeout(silence);
        signal.removeEventListener("abort", giveUp);
      }
      if (isLetGo()) return;
      // The stream of a run that is over ends by itself.
      if (!this.#isOver) this.#setConnected(false);
      await pause(Math.min(MAX_RETRY_MS, RETRY_MS * 2 ** failures), signal);
      failures += 1;
    }
  }

  #receive(message: string): void {
    const fields = new Map(
      message.split("\n").map((line) => {
        const at = line.indexOf(":");
        return [line.slice(0, at), line.slice(at + 1).trimStart()] as const;
      }),
    );
    const data = fields.get("data");
    if (data === undefined) return;
    const [seq = 0, part = 0] = (fields.get("id") ?? "").split("-").map(Number);
    const [lastSeq, lastPart] = this.#position;
    if (seq < lastSeq || (seq === lastSeq && part <= lastPart)) return;
    // The control plane checked both before it stored them.
    if (fields.get("event") === "text") this.#texts.push(JSON.parse(data) as AgentTextChunk);
    else this.#events.push(JSON.parse(data) as RunEvent);
    this.#position = [seq, part];
    this.#publishSoon();
  }

  #setConnected(isConnected: boolean): void {
    if (this.#isConnected === isConnected) return;
    this.#isConnected = isConnected;
    this.#publishSoon();
  }

  #publishSoon(): void {
    this.#publishing ??= setTimeout(() => {
      this.#publish();
    }, GATHER_MS);
  }

  #publish(): void {
    clearTimeout(this.#publishing);
    this.#publishing = undefined;
    this.#feed = {
      events: [...this.#events],
      texts: [...this.#texts],
      // This clock can be a little behind the one that dated the events.
      now: Math.max(Date.now(), Date.parse(this.#events.at(-1)?.at ?? "") || 0),
      isConnected: this.#isConnected,
    };
    for (const listener of this.#listeners) listener();
  }
}

const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });

type Request = { [K in RunCommandName]: { name: K; body: Commands[K] } }[RunCommandName];

function toRequest(command: Exclude<RunCommand, { type: "change_month_limit" }>): Request {
  switch (command.type) {
    case "approve": {
      const { briefVersion, limits } = command;
      return { name: "approve", body: { briefVersion, limits } };
    }
    case "edit_brief":
      return { name: "brief", body: command.edit };
    case "steer": {
      const { text, element } = command;
      return { name: "messages", body: { text, ...(element && { element }) } };
    }
    case "change_limits":
      return { name: "limits", body: { limits: command.limits } };
    case "pause":
    case "stop":
    case "resume":
      return { name: command.type, body: {} };
  }
}

const NOT_NOW: Record<RunCommand["type"], string> = {
  approve: "This brief isn’t waiting for approval any more.",
  edit_brief: "This brief can’t be changed any more.",
  steer: "The agent can’t get a message right now.",
  pause: "There’s nothing to pause right now.",
  stop: "This run is already stopping.",
  resume: "The run isn’t paused.",
  change_limits: "The limits can’t be changed right now.",
  change_month_limit: "The monthly limit can’t be changed right now.",
};

const OLD_BRIEF = "This brief is from an older version of Artisan. Start a new run.";

/** Says it for a person. Null when sending the command again may work. */
function whyRefused(command: RunCommand, code: string): string | null {
  switch (code) {
    case "not_allowed_now":
      return NOT_NOW[command.type];
    case "stale_brief":
      return command.type === "edit_brief"
        ? "The brief was changed in the meantime, such as in another window. Your words are still here. Look at the newest version, then save again."
        : "The brief has changed since. Look at it again before you approve it.";
    case "old_brief":
      return OLD_BRIEF;
    case "unknown_run":
      return "The control plane doesn’t have this run any more.";
    case "invalid_request":
      return "The control plane can’t accept that.";
    default:
      return null;
  }
}
