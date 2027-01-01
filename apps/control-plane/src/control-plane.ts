import {
  DEFAULT_LIMITS,
  editBrief,
  type ActiveStatus,
  type Brief,
  type BriefEdit,
  type Limits,
  type MonthBudget,
  type NewRepo,
  type PreviewElement,
  type RepoDetails,
  type RepoSettings,
  type RepoSummary,
  type RunInput,
  type RunList,
  type UploadInput,
} from "@artisan/core";
import {
  addRepo,
  changeRepoSettings,
  inTransaction,
  joinTransaction,
  listRepos,
  listRuns,
  lockMonth,
  lockRun,
  modelLedger,
  moneyLeft,
  noteCommand,
  readActiveRuns,
  readApprovedBrief,
  readBrief,
  readKeptUpload,
  readMessage,
  readMonthBudget,
  readRepoDetails,
  readRun,
  readRunFeed,
  readUnfinishedWork,
  readWaitingMessages,
  recordRunEvent,
  refuseSecretIds,
  repoExists,
  repoIdOf,
  saveBrief,
  saveUpload,
  StaleBriefError,
  setMonthLimit,
  runExists,
  UnknownRepoError,
  type FeedItem,
  type FeedPosition,
  type RunView,
  type Transaction,
  type Upload,
} from "@artisan/db";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { NodePostgresDataSource } from "@dbos-inc/node-pg-datasource";
import { Pool } from "pg";

import { checkInputs, inputKindOf, keepInputs, toUpload } from "./inputs.ts";
import { Outside, type OutsideOptions, type Timing } from "./outside.ts";
import { Previews, type OpenPreview } from "./previews.ts";
import { dollars, LEAST_ATTEMPT_MICRO_USD, system } from "./records.ts";
import { RunWorkflow } from "./run-workflow.ts";
import type { Transact } from "./transact.ts";
import { sourceVersion } from "./version.ts";

const DEFAULT_TIMING: Timing = {
  pollMs: 1000,
  stopGraceMs: 30_000,
  retryMs: 1000,
  callMs: 120_000,
  followMs: 30_000,
  settleMs: 65_000,
};

export interface ControlPlaneOptions extends Omit<OutsideOptions, "timing"> {
  databaseUrl: string;
  timing?: Partial<Timing>;
  /** Tests change this to act as a server with new code. */
  version?: string;
}

/** The month's money is spent or reserved, so no new run can be created. */
export class MonthLimitError extends Error {
  override readonly name = "MonthLimitError";
}

/** The proxy gives this host a key, and could not see what a sandbox sends it beside that. */
export class HostWithKeyError extends Error {
  override readonly name = "HostWithKeyError";
}

/**
 * What a person can do to a run. `key` is an idempotency key: once a command has taken effect, the
 * same command sent again with the same key does nothing. One that was refused can be sent again.
 */
export interface ControlPlane {
  /**
   * Keeps an image or a file for a day, and returns the input to create a run with. Its id is the
   * upload's idempotency key. Its kind is found from its content.
   */
  upload(upload: { id: string; name: string; content: Uint8Array }): Promise<UploadInput>;
  /** The repos that a run can start in. */
  listRepos(): Promise<RepoSummary[]>;
  /** A repo with all its settings. */
  readRepo(repoId: string): Promise<RepoDetails>;
  /** Returns the repo's id. */
  addRepo(key: string, repo: NewRepo): Promise<string>;
  /** Applies to what starts from now on, also in runs at work. `version` is the one that it changes. */
  changeRepo(
    key: string,
    change: { repoId: string; version: number; settings: RepoSettings },
  ): Promise<void>;
  /** The newest runs, or those created before the run `before`. */
  listRuns(page: { limit: number; before?: string }): Promise<RunList>;
  /** What all runs together have used this month, and may use. */
  readMonth(): Promise<MonthBudget>;
  /** The run's id is its idempotency key. Drafting its brief starts at once. */
  createRun(run: {
    runId: string;
    userId: string;
    repoId: string;
    inputs: RunInput[];
    limits?: Limits;
  }): Promise<void>;
  /** The message's id is its idempotency key. */
  steerRun(message: {
    runId: string;
    userId: string;
    messageId: string;
    text: string;
    /** What it is about, when it was written on the preview. */
    element?: PreviewElement;
  }): Promise<void>;
  /** An image or a file that the run was given, as it was kept. */
  readUpload(runId: string, id: string): Promise<Upload>;
  /** The newest version of the run's brief. */
  readBrief(runId: string): Promise<{ version: number; brief: Brief }>;
  /** Saves the next version, while the brief waits for approval. */
  editBrief(key: string, edit: { runId: string; userId: string } & BriefEdit): Promise<void>;
  approveRun(
    key: string,
    approval: { runId: string; userId: string; briefVersion: number; limits: Limits },
  ): Promise<void>;
  /** Returns once the request is recorded. The run pauses when its work has ended. */
  pauseRun(key: string, request: { runId: string; userId: string }): Promise<void>;
  /** The same, unless nothing is under way. Then the run stops at once. */
  stopRun(key: string, request: { runId: string; userId: string }): Promise<void>;
  /**
   * Goes back to where the run paused, unless `to` says otherwise. A paused check goes back to the
   * agent if a message is waiting.
   */
  resumeRun(
    key: string,
    request: { runId: string; userId: string; to?: ActiveStatus },
  ): Promise<void>;
  /** Applies from the next attempt or check. */
  changeLimits(
    key: string,
    change: { runId: string; userId: string; limits: Limits },
  ): Promise<void>;
  changeMonthLimit(key: string, change: { userId: string; microUsd: number }): Promise<void>;
  /**
   * Returns a run's events and what its agents wrote, in order, from after this position. Also says
   * whether any more can follow.
   */
  readFeed(runId: string, after: FeedPosition): Promise<{ items: FeedItem[]; isOver: boolean }>;
  /**
   * Starts the app in the sandbox of the agent at work, if it is not running there yet, and says
   * how far it is. Returns soon, so ask again until it is ready, and now and then after that.
   */
  openPreview(runId: string): Promise<OpenPreview>;
  shutdown(): Promise<void>;
}

/** How often to look for a worker that should have started. */
const WORKER_TRIES = 10;

const UNFINISHED = ["PENDING", "ENQUEUED", "DELAYED"] as const;
const isUnfinished = (status: string) => UNFINISHED.some((unfinished) => unfinished === status);

const user = (id: string) => ({ kind: "user", id }) as const;
const workerId = (run: Pick<RunView, "id" | "stretch">) => `run/${run.id}/${String(run.stretch)}`;

/**
 * Starts the control plane and continues every run that was under way. There can be only one in a
 * process, because DBOS is global, and only one for a database.
 */
export async function startControlPlane(options: ControlPlaneOptions): Promise<ControlPlane> {
  const { databaseUrl, model } = options;
  const timing = { ...DEFAULT_TIMING, ...options.timing };
  const version = options.version ?? (await sourceVersion());

  const pool = new Pool({ connectionString: databaseUrl });
  // An idle connection that breaks is replaced, and must not end the process.
  pool.on("error", (error) => {
    console.error("Lost an idle database connection:", error.message);
  });
  const source = new NodePostgresDataSource("artisan", { connectionString: databaseUrl });
  const transact: Transact = (name, work) =>
    source.runTransaction(() => joinTransaction(source.client, work), { name });
  const outside = new Outside({ ...options, timing }, pool, modelLedger(pool));
  const previews = new Previews(options.sandboxes, outside, pool, timing);
  const run = new RunWorkflow(outside, transact, {
    model,
    stopGraceMs: timing.stopGraceMs,
    retryMs: timing.retryMs,
    callMs: timing.callMs,
  });

  const work = DBOS.registerWorkflow((runId: string, stretch: number) => run.work(runId, stretch), {
    name: "work",
  });
  const startWork = (runId: string, stretch: number) =>
    DBOS.startWorkflow(work, { workflowID: workerId({ id: runId, stretch }) })(runId, stretch);

  /** Waits for the workflow that is ending the work, then checks that it did. */
  const settle = DBOS.registerWorkflow(
    async (runId: string, stretch: number) => {
      // DBOS would wait for ever for a workflow that was never started. A worker that is about to
      // start gets a moment. One that starts later still finds the request.
      let exists = false;
      for (let tries = 0; !exists && tries < WORKER_TRIES; tries++) {
        if (tries > 0) await DBOS.sleepms(timing.retryMs);
        exists = (await DBOS.getWorkflowStatus(workerId({ id: runId, stretch }))) !== null;
      }
      if (exists) {
        await DBOS.retrieveWorkflow(workerId({ id: runId, stretch }))
          .getResult()
          .catch(() => undefined);
      }
      await run.close(runId, stretch);
    },
    { name: "settle" },
  );

  /** Closes a run whose workflow cannot continue. */
  const recover = DBOS.registerWorkflow(
    async (runId: string, stretch: number, why: string) => {
      // If the old code came back, its workflow would otherwise carry on with a run that has moved.
      if (await DBOS.getWorkflowStatus(workerId({ id: runId, stretch }))) {
        await DBOS.cancelWorkflow(workerId({ id: runId, stretch }));
      }
      await run.close(runId, stretch, why);
    },
    { name: "recover" },
  );

  // These are workflows because each may have to start another one. A crash in between would leave
  // a run that says it is running with nothing working on it. DBOS stores what they are given, so
  // none of them takes text that a person typed.

  type Of<K extends keyof ControlPlane> = Parameters<ControlPlane[K]>[1];

  /** Applies a command unless one with this key already was. Then it returns nothing. */
  const applyOnce = <T>(key: string, apply: (tx: Transaction) => Promise<T>) =>
    transact("apply-command", async (tx) => ((await noteCommand(tx, key)) ? apply(tx) : null));

  const approve = DBOS.registerWorkflow(
    async (key: string, { runId, userId, briefVersion, limits }: Of<"approveRun">) => {
      const stretch = await applyOnce(key, async (tx) => {
        await lockRun(tx, runId);
        const { seq } = await recordRunEvent(tx, {
          type: "run.approved",
          version: 1,
          runId,
          actor: user(userId),
          payload: { briefVersion, limits },
        });
        await recordRunEvent(tx, {
          type: "task.created",
          version: 1,
          runId,
          actor: system,
          taskId: "task-1",
          payload: {
            title: (await readApprovedBrief(tx, runId)).title,
            branch: `artisan/${runId}`,
          },
        });
        return seq;
      });
      if (stretch !== null) await startWork(runId, stretch);
    },
    { name: "approve" },
  );

  const request = async (
    key: string,
    runId: string,
    event: "run.pause_requested" | "run.stop_requested",
    userId: string,
  ) => {
    const settling = await applyOnce(key, async (tx) => {
      const { status, stretch } = await lockRun(tx, runId);
      const isActive = status === "drafting" || status === "running" || status === "checking";
      const stopsNow = event === "run.stop_requested" && !isActive;
      const type = stopsNow ? "run.stopped" : event;
      const actor = user(userId);
      await recordRunEvent(tx, { type, version: 1, runId, actor, payload: {} });
      return stopsNow ? null : { stretch };
    });
    if (settling) await DBOS.startWorkflow(settle)(runId, settling.stretch);
  };
  const pause = DBOS.registerWorkflow(
    (key: string, { runId, userId }: Of<"pauseRun">) =>
      request(key, runId, "run.pause_requested", userId),
    { name: "pause" },
  );
  const stop = DBOS.registerWorkflow(
    (key: string, { runId, userId }: Of<"stopRun">) =>
      request(key, runId, "run.stop_requested", userId),
    { name: "stop" },
  );

  const resume = DBOS.registerWorkflow(
    async (key: string, { runId, userId, to }: Of<"resumeRun">) => {
      const resumed = await applyOnce(key, async (tx) => {
        const { resumeTo } = await lockRun(tx, runId);
        // A check would not show a message to anyone, so an agent gets it first.
        const hasMessage = (await readWaitingMessages(tx, runId)).length > 0;
        const usual = resumeTo === "checking" && hasMessage ? "running" : resumeTo;
        const target = to ?? usual ?? "running";
        const { seq } = await recordRunEvent(tx, {
          type: "run.resumed",
          version: 1,
          runId,
          actor: user(userId),
          payload: { to: target },
        });
        return { target, stretch: seq };
      });
      if (resumed) await startWork(runId, resumed.stretch);
    },
    { name: "resume" },
  );

  const changeLimits = DBOS.registerWorkflow(
    async (key: string, { runId, userId, limits }: Of<"changeLimits">) => {
      await applyOnce(key, async (tx) => {
        await lockRun(tx, runId);
        await recordRunEvent(tx, {
          type: "run.limits_changed",
          version: 1,
          runId,
          actor: user(userId),
          payload: { limits },
        });
      });
    },
    { name: "change-limits" },
  );
  const changeMonthLimit = DBOS.registerWorkflow(
    async (key: string, { userId, microUsd }: Of<"changeMonthLimit">) => {
      await applyOnce(key, (tx) => setMonthLimit(tx, microUsd, userId));
    },
    { name: "change-month-limit" },
  );

  const command =
    <T>(name: string, workflow: (key: string, input: T) => Promise<void>) =>
    // The workflow gets a new id each time, because DBOS never runs a cancelled one again.
    async (key: string, input: T) => {
      // DBOS stores both before the workflow has looked at them.
      refuseSecretIds({ commandId: key, input });
      const handle = await DBOS.startWorkflow(workflow)(`${name}/${key}`, input);
      await handle.getResult();
    };

  DBOS.setConfig({
    name: "artisan",
    systemDatabaseUrl: databaseUrl,
    applicationVersion: version,
    logLevel: "error",
  });
  await DBOS.launch();
  await recoverRuns();

  /** DBOS continues workflows from this version by itself. This takes care of all the others. */
  async function recoverRuns() {
    const unfinished = await DBOS.listWorkflows({ status: [...UNFINISHED] });
    const isCurrent = (status: { applicationVersion?: string }) =>
      status.applicationVersion === version;
    const willStart = new Set(
      unfinished
        .filter(({ workflowName }) => workflowName === "approve" || workflowName === "resume")
        .filter(isCurrent)
        .map(({ input }) => (input?.[1] as { runId?: string } | undefined)?.runId),
    );

    // DBOS continues a recovery or a settling that was cut off, so a second one is not needed.
    const willClose = new Set(
      unfinished
        .filter(({ workflowName }) => workflowName === "recover" || workflowName === "settle")
        .filter(isCurrent)
        .map(({ input }) => workerId({ id: String(input?.[0]), stretch: Number(input?.[1]) })),
    );

    for (const active of await readActiveRuns(pool)) {
      if (willClose.has(workerId(active))) continue;
      const worker = await DBOS.getWorkflowStatus(workerId(active));
      if (worker ? isCurrent(worker) && isUnfinished(worker.status) : willStart.has(active.id))
        continue;
      // Creating a run and starting its worker are two steps, and the server may stop between them.
      if (!worker && active.status === "drafting" && active.stretch === 0 && !active.requested) {
        await startWork(active.id, 0);
        continue;
      }
      const why =
        worker && !isCurrent(worker)
          ? "The server restarted with different code, so this work could not continue."
          : "The work ended unexpectedly.";
      await DBOS.startWorkflow(recover)(active.id, active.stretch, `${why} Resume to continue.`);
    }
    const stale = unfinished.filter((status) => !isCurrent(status));
    await DBOS.cancelWorkflows(stale.map(({ workflowID }) => workflowID));
  }

  /** A sandbox with such a host could not be created. */
  function refuseHostsWithKeys({ allowedHosts }: RepoSettings) {
    const host = options.agentNetwork.injectedCredentials.find((one) =>
      allowedHosts.includes(one.host),
    )?.host;
    if (host === undefined) return;
    throw new HostWithKeyError(
      `Agents reach ${host} with a key that Artisan adds, so it cannot be listed as a host too.`,
    );
  }

  return {
    async upload({ id, name, content }) {
      const { mediaType } = await saveUpload(pool, await toUpload(id, name, content));
      return { kind: inputKindOf(mediaType), artifact: { id, mediaType } };
    },
    // These store text that a person typed, so they do not go through DBOS.
    async createRun({ runId, userId, repoId, inputs, limits = DEFAULT_LIMITS }) {
      await inTransaction(pool, async (tx) => {
        await lockMonth(tx);
        if (await runExists(tx, runId)) return;
        if (!(await repoExists(tx, repoId))) {
          throw new UnknownRepoError("There is no repo with this id");
        }
        await checkInputs(tx, repoId, inputs);
        const month = await readMonthBudget(tx);
        if (moneyLeft(month) < LEAST_ATTEMPT_MICRO_USD) {
          throw new MonthLimitError(
            `All runs together have spent or reserved this month's ${dollars(month.limitMicroUsd)} limit. Raise the monthly limit to create a run.`,
          );
        }
        await recordRunEvent(tx, {
          type: "run.created",
          version: 1,
          runId,
          actor: user(userId),
          payload: { repoId, inputs, limits },
        });
        await keepInputs(tx, runId, inputs);
      });
      // Also when the run exists already, because the server may have stopped right here. A worker
      // that has been started is not started again.
      const { status, stretch } = await readRun(pool, runId);
      if (status === "drafting" && stretch === 0) await startWork(runId, 0);
    },
    listRepos: () => listRepos(pool),
    readRepo: (repoId) => readRepoDetails(pool, repoId),
    // These also hold what a person typed, and start no work.
    addRepo: (key, repo) =>
      inTransaction(pool, async (tx) => {
        refuseHostsWithKeys(repo.settings);
        return (await noteCommand(tx, `add-repo/${key}`)) ? addRepo(tx, repo) : repoIdOf(repo);
      }),
    changeRepo: (key, { repoId, version, settings }) =>
      inTransaction(pool, async (tx) => {
        refuseHostsWithKeys(settings);
        if (await noteCommand(tx, `change-repo/${key}`)) {
          await changeRepoSettings(tx, repoId, version, settings);
        }
      }),
    listRuns: (page) => listRuns(pool, page),
    readMonth: () => readMonthBudget(pool),
    readUpload: (runId, id) => readKeptUpload(pool, runId, id),
    readBrief: (runId) => readBrief(pool, runId),
    editBrief: (key, { runId, userId, ...edit }) =>
      inTransaction(pool, async (tx) => {
        await lockRun(tx, runId);
        if (!(await noteCommand(tx, `edit-brief/${key}`))) return;
        const { version: replaces, brief } = await readBrief(tx, runId);
        if (edit.briefVersion !== replaces) {
          throw new StaleBriefError(
            `This edit is for brief version ${String(edit.briefVersion)}, but the latest is ${String(replaces)}`,
          );
        }
        const version = await saveBrief(tx, runId, editBrief(brief, edit));
        await recordRunEvent(tx, {
          type: "brief.edited",
          version: 1,
          runId,
          actor: user(userId),
          payload: { version, replaces },
        });
      }),
    steerRun: ({ runId, userId, messageId, text, element }) =>
      inTransaction(pool, async (tx) => {
        await lockRun(tx, runId);
        if ((await readMessage(tx, runId, messageId)) !== undefined) return;
        const sent = { type: "steer.sent", runId, actor: user(userId) } as const;
        await recordRunEvent(
          tx,
          element
            ? { ...sent, version: 2, payload: { messageId, text, element } }
            : { ...sent, version: 1, payload: { messageId, text } },
        );
      }),
    approveRun: command("approve", approve),
    pauseRun: command("pause", pause),
    stopRun: command("stop", stop),
    resumeRun: command("resume", resume),
    changeLimits: command("change-limits", changeLimits),
    changeMonthLimit: command("change-month-limit", changeMonthLimit),
    async readFeed(runId, after) {
      // Before the feed, so that a run which is over by then has everything in it.
      const { status } = await readRun(pool, runId);
      let isOver = status === "stopped" || status === "pull_request_open";
      if (isOver) {
        const { attempts, checks, sandboxes } = await readUnfinishedWork(pool, runId);
        isOver = attempts.length + checks.length + sandboxes.length === 0;
      }
      return { items: await readRunFeed(pool, runId, after), isOver };
    },
    openPreview: (runId) => previews.open(runId),
    async shutdown() {
      previews.close();
      await DBOS.shutdown();
      await pool.end();
    },
  };
}
