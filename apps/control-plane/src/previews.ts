import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import {
  hasSecret,
  SandboxError,
  type ExecRef,
  type OutputChunk,
  type PreviewState,
  type PreviewUrl,
  type SandboxProvider,
  type SandboxRef,
} from "@artisan/core";
import {
  readPreviewSettings,
  readRun,
  readUnfinishedWork,
  readWork,
  type Queryable,
} from "@artisan/db";

import type { Outside, Timing } from "./outside.ts";
import { plainText, withLimit } from "./problem.ts";
import { Reader } from "./reader.ts";

export type OpenPreview =
  | Exclude<PreviewState, { state: "ready" }>
  | {
      state: "ready";
      id: string;
      /** The provider's own. It can change while the app stays the same. */
      address: PreviewUrl;
      /** Aborted once the app is gone for good. Something else could then use its address. */
      gone: AbortSignal;
    };

/** One agent's copy of the app, with the settings that it runs with. New settings make another one. */
interface App {
  /** Tells these settings from others. */
  tag: string;
  command: string;
  port: number;
  sandbox: SandboxRef;
  state: "starting" | "running" | "failed";
  askedAt: number;
  address?: PreviewUrl;
  /** When to ask the provider for a new address, before this one ends. */
  renewAt: number;
  isAnswering: boolean;
  /** Aborted once its sandbox is gone, or its settings are out of date. */
  gone: AbortController;
  /** Done when nothing of it runs any more, as far as is known. */
  ended?: Promise<void>;
  /** Under way while the app is being looked for, so that several pages cause only one search. */
  looking?: Promise<void> | undefined;
}

/** Holds what a command prints first. */
const MARK = "ARTISAN_PREVIEW_START";
/**
 * An id of the call that started the command, and the tag of the settings that it was for, on a
 * line of their own. Before settings could change, there was no tag, and then it has to start anew.
 */
const MARKED = /(?:^|\n)([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?:-([0-9a-f]{32}))?)\n/;
/** A shell can print a warning before the mark. What comes after this much is not looked at. */
const MAX_START = 1000;
/** The app has no time limit of its own. It ends with its sandbox. */
const MAX_SECONDS = 24 * 60 * 60;
/** How long one question waits for the app. The next one finds what came of it. */
const PATIENCE_MS = 1000;
/** The first page of a development server can take long, because it is built when asked for. */
const ANSWER_MS = 30_000;
const MAX_RETRY_MS = 30_000;
/** An app that ran this long worked, so if it ends, the waits between tries start short again. */
const STEADY_MS = 30_000;
/** An app that keeps failing is tried again only while someone still asks for it. */
const WANTED_MS = 60_000;

/**
 * Runs a repo's app in the sandbox of the agent that is changing it, once someone wants to see it.
 *
 * Nothing about this is recorded, because no state of a run follows from it. After a restart, the
 * idempotency keys lead back to the app that is already running.
 */
export class Previews {
  readonly #sandboxes: SandboxProvider;
  readonly #outside: Pick<Outside, "loadCode">;
  readonly #database: Queryable;
  readonly #timing: Pick<Timing, "retryMs" | "callMs">;
  /** By run and attempt. Each is here until its sandbox is gone, or another takes its place. */
  readonly #apps = new Map<string, App>();
  readonly #closing = new AbortController();

  constructor(
    sandboxes: SandboxProvider,
    outside: Pick<Outside, "loadCode">,
    database: Queryable,
    timing: Pick<Timing, "retryMs" | "callMs">,
  ) {
    this.#sandboxes = sandboxes;
    this.#outside = outside;
    this.#database = database;
    this.#timing = timing;
  }

  async open(runId: string): Promise<OpenPreview> {
    await readRun(this.#database, runId);
    const settings = await readPreviewSettings(this.#database, runId);
    // No real key may enter a sandbox. The run itself does not depend on this command.
    const isRefused = settings !== null && hasSecret(settings.command);
    if (!settings || isRefused) this.#end(runId);
    if (!settings) return { state: "none" };
    const { attempts } = await readUnfinishedWork(this.#database, runId);
    // An agent that drafts the brief changes nothing that could be seen.
    const attempt = attempts.find(({ taskId }) => taskId !== null);
    if (!attempt) return { state: "off" };
    if (!attempt.sandbox) return { state: "starting" };
    if (isRefused) return { state: "failed" };

    const id = `${runId}/${attempt.id}`;
    const tag = tagOf(settings);
    let app = this.#apps.get(id);
    if (app?.tag !== tag || app.gone.signal.aborted) {
      const old = app;
      old?.gone.abort();
      app = {
        ...{ tag, ...settings, sandbox: attempt.sandbox },
        ...{ state: "starting", askedAt: Date.now(), renewAt: 0, isAnswering: false },
        gone: new AbortController(),
      };
      this.#apps.set(id, app);
      app.ended = this.#keepRunning(app, runId, attempt.id, old?.ended);
    }
    app.askedAt = Date.now();
    if (app.state !== "running") return { state: app.state };

    const found = app;
    found.looking ??= this.#look(found).finally(() => {
      found.looking = undefined;
    });
    await Promise.race([found.looking, delay(PATIENCE_MS)]);
    const { address, isAnswering, gone } = found;
    // The renewal can fail or take longer than this waited.
    const isExpired = !address || Date.parse(address.expiresAt) <= Date.now();
    if (isExpired || !isAnswering || gone.signal.aborted) return { state: "starting" };
    // With other settings it is another app, so a page that shows the old one has to load it.
    return { state: "ready", id: `${id}/${tag}`, address, gone: gone.signal };
  }

  /** Ends the apps of a run. Each stays here until it has, so that the next one can wait for it. */
  #end(runId: string): void {
    for (const [id, { gone }] of this.#apps) if (id.startsWith(`${runId}/`)) gone.abort();
  }

  /** Stops following the apps. They go on in their sandboxes. */
  close(): void {
    this.#closing.abort();
  }

  /**
   * Starts the app, and starts it again whenever it ends, until its sandbox or its settings are
   * gone. The app before it has to end first, because both may want the same port.
   */
  async #keepRunning(
    app: App,
    runId: string,
    attemptId: string,
    before?: Promise<void>,
  ): Promise<void> {
    await before;
    const id = `${runId}/${attemptId}`;
    const { sandbox, command } = app;
    const signal = AbortSignal.any([this.#closing.signal, app.gone.signal]);
    const isOver = () => signal.aborted;
    const { retryMs, callMs } = this.#timing;
    const mark = `${randomUUID()}-${app.tag}`;
    let tries = 1;
    let failures = 0;
    try {
      while (!isOver() && Date.now() - app.askedAt < WANTED_MS) {
        const begunAt = Date.now();
        try {
          // The workflow loads the same code with the same key, so this only waits for that.
          const { commit } = await readWork(this.#database, runId);
          await withLimit(
            () => this.#outside.loadCode(runId, attemptId, sandbox, commit?.hash),
            callMs,
          );
          const started = await withLimit(
            () =>
              this.#sandboxes.exec(sandbox, {
                idempotencyKey: `${id}/preview/${String(tries)}`,
                // What it prints first tells a command that this call started from one that it found.
                argv: ["sh", "-c", `printenv ${MARK}; ${command}`],
                env: { [MARK]: mark },
                maxSeconds: MAX_SECONDS,
              }),
            callMs,
          );
          const isFound = await this.#untilExit(app, started, mark);
          // The key of a command that has ended would only find that one again.
          tries++;
          // This may have ended long ago, before a restart or while nobody was looking. It says
          // nothing about whether the app would start now.
          if (isFound) {
            app.state = "starting";
            app.isAnswering = false;
            continue;
          }
        } catch (error) {
          if (error instanceof SandboxError && error.code === "lost") return;
          logError(error);
        }
        if (isOver()) return;
        app.state = "failed";
        app.isAnswering = false;
        failures = Date.now() - begunAt > STEADY_MS ? 1 : failures + 1;
        await delay(Math.min(MAX_RETRY_MS, retryMs * 2 ** (failures - 1)), undefined, { signal });
      }
    } catch (error) {
      if (!isOver()) logError(error);
    } finally {
      if (this.#apps.get(id) === app) this.#apps.delete(id);
      app.gone.abort();
    }
  }

  /**
   * Returns whether an earlier call had started the command, and not the one with this mark. Ends
   * it if it is for other settings than the app has, or once the app's own are out of date. The
   * rest of the output is read only to learn of the end. It is not kept, as it could hold anything.
   */
  async #untilExit(app: App, command: ExecRef, mark: string): Promise<boolean> {
    let start = "";
    let isKilled = false;
    const reader = new Reader<OutputChunk>(this.#sandboxes.output(command, 0));
    try {
      while (!this.#closing.signal.aborted) {
        const item = await reader.next(1000);
        if (item?.done || item?.value.kind === "exit") break;
        if (item && start.length < MAX_START) {
          start = (start + Buffer.from(item.value.data).toString("latin1")).slice(0, MAX_START);
        }
        const marked = MARKED.exec(start);
        const isOutOfDate = app.gone.signal.aborted || (marked !== null && marked[2] !== app.tag);
        if (!isOutOfDate) {
          // Without a mark by now, such as in a sandbox that cannot print one, it is taken as new.
          if (marked || !item || start.length === MAX_START) app.state = "running";
        } else if (!isKilled) {
          app.state = "starting";
          app.isAnswering = false;
          await withLimit(() => this.#sandboxes.kill(command), this.#timing.callMs);
          isKilled = true;
        }
      }
      const found = MARKED.exec(start)?.[1];
      return found !== undefined && found !== mark;
    } finally {
      reader.close();
    }
  }

  /** Sees to it that there is an address, and that something answers there. */
  async #look(app: App): Promise<void> {
    try {
      if (!app.address || Date.now() >= app.renewAt) {
        const address = await withLimit(
          () => this.#sandboxes.preview(app.sandbox, app.port),
          this.#timing.callMs,
        );
        app.address = address;
        app.renewAt = Date.now() + (Date.parse(address.expiresAt) - Date.now()) * 0.9;
      }
      if (app.isAnswering) return;
      const response = await fetch(app.address.url, {
        redirect: "manual",
        signal: AbortSignal.timeout(ANSWER_MS),
      });
      await response.body?.cancel();
      app.isAnswering = true;
    } catch {
      // It is not listening yet, or the provider is out of reach. The next question tries again.
    }
  }
}

const tagOf = ({ command, port }: { command: string; port: number }) =>
  createHash("sha256")
    .update(JSON.stringify([command, port]))
    .digest("hex")
    .slice(0, 32);

const logError = (error: unknown) => {
  const text = error instanceof Error ? error.message : String(error);
  console.error("A preview failed:", plainText(text, 1000));
};
