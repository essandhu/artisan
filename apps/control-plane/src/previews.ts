import { randomUUID } from "node:crypto";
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

/** One agent's copy of the app. */
interface App {
  state: "starting" | "running" | "failed";
  askedAt: number;
  address?: PreviewUrl;
  /** When to ask the provider for a new address, before this one ends. */
  renewAt: number;
  isAnswering: boolean;
  gone: AbortController;
  /** Under way while the app is being looked for, so that several pages cause only one search. */
  looking?: Promise<void> | undefined;
}

/** Holds what a command prints first. */
const MARK = "ARTISAN_PREVIEW_START";
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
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
  /** By run and attempt. Each is here until its sandbox is gone. */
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
    if (!settings) return { state: "none" };
    const { attempts } = await readUnfinishedWork(this.#database, runId);
    // An agent that drafts the brief changes nothing that could be seen.
    const attempt = attempts.find(({ taskId }) => taskId !== null);
    if (!attempt) return { state: "off" };
    if (!attempt.sandbox) return { state: "starting" };
    // No real key may enter a sandbox. The run itself does not depend on this command.
    if (hasSecret(settings.command)) return { state: "failed" };

    const id = `${runId}/${attempt.id}`;
    const { sandbox } = attempt;
    let app = this.#apps.get(id);
    if (!app) {
      app = {
        state: "starting",
        askedAt: Date.now(),
        renewAt: 0,
        isAnswering: false,
        gone: new AbortController(),
      };
      this.#apps.set(id, app);
      void this.#keepRunning(app, runId, attempt.id, sandbox, settings.command);
    }
    app.askedAt = Date.now();
    if (app.state !== "running") return { state: app.state };

    const found = app;
    found.looking ??= this.#look(found, sandbox, settings.port).finally(() => {
      found.looking = undefined;
    });
    await Promise.race([found.looking, delay(PATIENCE_MS)]);
    const { address, isAnswering, gone } = found;
    // The renewal can fail or take longer than this waited.
    const isExpired = !address || Date.parse(address.expiresAt) <= Date.now();
    if (isExpired || !isAnswering || gone.signal.aborted) return { state: "starting" };
    return { state: "ready", id, address, gone: gone.signal };
  }

  /** Stops following the apps. They go on in their sandboxes. */
  close(): void {
    this.#closing.abort();
  }

  /** Starts the app, and starts it again whenever it ends, until its sandbox is gone. */
  async #keepRunning(
    app: App,
    runId: string,
    attemptId: string,
    sandbox: SandboxRef,
    command: string,
  ): Promise<void> {
    const id = `${runId}/${attemptId}`;
    const { signal } = this.#closing;
    const { retryMs, callMs } = this.#timing;
    const mark = randomUUID();
    let tries = 1;
    let failures = 0;
    try {
      while (!signal.aborted && Date.now() - app.askedAt < WANTED_MS) {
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
          app.state = "running";
          const isFound = await this.#untilExit(started, mark);
          // The key of a command that has ended would only find that one again.
          tries++;
          // This may have ended long ago, before a restart or while nobody was looking. It says
          // nothing about whether the app would start now.
          if (isFound) continue;
        } catch (error) {
          if (error instanceof SandboxError && error.code === "lost") return;
          logError(error);
        }
        app.state = "failed";
        app.isAnswering = false;
        failures = Date.now() - begunAt > STEADY_MS ? 1 : failures + 1;
        await delay(Math.min(MAX_RETRY_MS, retryMs * 2 ** (failures - 1)), undefined, { signal });
      }
    } catch (error) {
      if (!signal.aborted) logError(error);
    } finally {
      this.#apps.delete(id);
      app.gone.abort();
    }
  }

  /**
   * Returns whether an earlier call had started the command, and not the one with this mark. The
   * rest of the output is read only to learn of the end. It is not kept, as it could hold anything.
   */
  async #untilExit(command: ExecRef, mark: string): Promise<boolean> {
    let start = Buffer.alloc(0);
    const isFound = () => {
      const text = start.toString("latin1");
      return UUID.test(text) && text !== mark;
    };
    const reader = new Reader<OutputChunk>(this.#sandboxes.output(command, 0));
    try {
      while (!this.#closing.signal.aborted) {
        const item = await reader.next(1000);
        if (item?.done || item?.value.kind === "exit") break;
        if (item && start.length < mark.length) {
          start = Buffer.concat([start, item.value.data]).subarray(0, mark.length);
        }
      }
      return isFound();
    } finally {
      reader.close();
    }
  }

  /** Sees to it that there is an address, and that something answers there. */
  async #look(app: App, sandbox: SandboxRef, port: number): Promise<void> {
    try {
      if (!app.address || Date.now() >= app.renewAt) {
        const address = await withLimit(
          () => this.#sandboxes.preview(sandbox, port),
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

const logError = (error: unknown) => {
  const text = error instanceof Error ? error.message : String(error);
  console.error("A preview failed:", plainText(text, 1000));
};
