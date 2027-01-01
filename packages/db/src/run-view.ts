import {
  briefSchema,
  removeSecrets,
  type ActiveStatus,
  type AttemptOutcome,
  type Brief,
  type PreviewElement,
  type RunInput,
  type RunStatus,
  type SandboxRef,
  type TranscriptRef,
} from "@artisan/core";

import type { Queryable, Transaction } from "./transaction.ts";

export interface RunView {
  id: string;
  repoId: string;
  status: RunStatus;
  requested: "pause" | "stop" | null;
  resumeTo: ActiveStatus | null;
  /**
   * The `seq` of the approval or resumption that began the current stretch of work, or 0 before
   * the first. One workflow does the work of one stretch.
   */
  stretch: number;
}

export class UnknownRunError extends Error {
  override readonly name = "UnknownRunError";
}

const selectRun = async (database: Queryable, runId: string, lock: "" | "for update") => {
  const { rows } = await database.query<{
    repo_id: string;
    status: RunStatus;
    requested: "pause" | "stop" | null;
    resume_to: ActiveStatus | null;
  }>(`select repo_id, status, requested, resume_to from run where id = $1 ${lock}`, [runId]);
  const [row] = rows;
  if (!row) throw new UnknownRunError(`There is no run ${runId}`);

  // Read after the lock is held, so that it matches the row.
  const events = await database.query<{ stretch: number }>(
    `select coalesce(max(seq), 0) as stretch from event
     where run_id = $1 and type in ('run.approved', 'run.resumed')`,
    [runId],
  );
  return {
    id: runId,
    repoId: row.repo_id,
    status: row.status,
    requested: row.requested,
    resumeTo: row.resume_to,
    stretch: events.rows[0]?.stretch ?? 0,
  };
};

export const readRun = (database: Queryable, runId: string): Promise<RunView> =>
  selectRun(database, runId, "");

export async function runExists(database: Queryable, runId: string): Promise<boolean> {
  const { rows } = await database.query("select 1 from run where id = $1", [runId]);
  return rows.length > 0;
}

export async function repoExists(database: Queryable, repoId: string): Promise<boolean> {
  const { rows } = await database.query("select 1 from repo where id = $1", [repoId]);
  return rows.length > 0;
}

/** Makes other writers to this run wait until the transaction ends, so what it reads stays true. */
export const lockRun = (transaction: Transaction, runId: string): Promise<RunView> =>
  selectRun(transaction, runId, "for update");

/** Runs with work under way, or that a person has asked to pause or stop. */
export async function readActiveRuns(database: Queryable): Promise<RunView[]> {
  const { rows } = await database.query<{ id: string }>(
    "select id from run where status in ('drafting', 'running', 'checking') or requested is not null",
  );
  return Promise.all(rows.map((row) => readRun(database, row.id)));
}

export interface AttemptView {
  id: string;
  outcome: AttemptOutcome | null;
  /** Whether a check has passed or failed since it began. */
  isChecked: boolean;
}

/** Everything the next piece of work depends on, apart from the budget. */
export interface WorkView {
  task: { id: string; branch: string };
  /** The newest attempt at the task. */
  attempt: AttemptView | null;
  /** How many there were at the task, without those that drafted the brief. */
  attempts: number;
  checks: number;
  /** The newest saved work, and how its newest finished check went. */
  commit: { hash: string; check: { id: string; result: "passed" | "failed" } | null } | null;
  /** The newest check that passed or failed, whatever work it was of. */
  lastCheck: { id: string; result: "passed" | "failed"; commit: string } | null;
  /** Whether a person sent a paused check back to an agent, and none has started since. */
  isSentBack: boolean;
  /** Messages that no agent has received yet, oldest first. */
  waitingMessages: string[];
}

export async function readWork(database: Queryable, runId: string): Promise<WorkView> {
  const tasks = await database.query<{ id: string; branch: string }>(
    "select id, branch from task where run_id = $1 order by created_at limit 1",
    [runId],
  );
  const [task] = tasks.rows;
  if (!task) throw new Error(`Run ${runId} has no task`);

  const attempts = await database.query<AttemptView>(
    `select id, outcome, exists (
       select 1 from check_result where run_id = $1 and result in ('passed', 'failed')
         and started_at > attempt.started_at) as "isChecked"
     from attempt
     where run_id = $1 and task_id is not null order by started_at desc limit 1`,
    [runId],
  );
  const counts = await database.query<{ attempts: number; checks: number }>(
    `select (select count(*)::int from attempt where run_id = $1 and task_id is not null) as attempts,
       (select count(*)::int from check_result where run_id = $1) as checks`,
    [runId],
  );
  const commits = await database.query<{
    hash: string;
    check_id: string | null;
    result: "passed" | "failed" | null;
  }>(
    `select work.commit as hash, checked.id as check_id, checked.result
     from (select commit from attempt where run_id = $1 and commit is not null
           order by started_at desc limit 1) work
     left join lateral (
       select id, result from check_result
       where run_id = $1 and commit = work.commit and result in ('passed', 'failed')
       order by started_at desc limit 1) checked on true`,
    [runId],
  );
  const [commit] = commits.rows;
  const lastChecks = await database.query<NonNullable<WorkView["lastCheck"]>>(
    `select id, result, commit from check_result
     where run_id = $1 and result in ('passed', 'failed') order by started_at desc limit 1`,
    [runId],
  );
  // Only a resumption from a paused check says anything about this, so the others are left out.
  const resumptions = await database.query<{ to: string }>(
    `select resumed.payload->>'to' as to from event resumed
     where resumed.run_id = $1 and resumed.type = 'run.resumed'
       and resumed.seq > (select coalesce(max(seq), 0) from event
         where run_id = $1 and type = 'attempt.started' and task_id = $2)
       and (select payload->>'resumeTo' from event paused
         where paused.run_id = $1 and paused.type = 'run.paused' and paused.seq < resumed.seq
         order by paused.seq desc limit 1) = 'checking'
     order by resumed.seq desc limit 1`,
    [runId, task.id],
  );
  return {
    task,
    attempt: attempts.rows[0] ?? null,
    attempts: counts.rows[0]?.attempts ?? 0,
    checks: counts.rows[0]?.checks ?? 0,
    commit: commit
      ? {
          hash: commit.hash,
          check:
            commit.check_id !== null && commit.result !== null
              ? { id: commit.check_id, result: commit.result }
              : null,
        }
      : null,
    lastCheck: lastChecks.rows[0] ?? null,
    isSentBack: resumptions.rows[0]?.to === "running",
    waitingMessages: await readWaitingMessages(database, runId),
  };
}

/** The newest work with all it takes to push it, if it has passed its check. */
export async function readWorkToPush(
  database: Queryable,
  runId: string,
): Promise<{
  branch: string;
  commit: string;
  /** The first commit that the run made. */
  firstCommit: string;
  title: string;
  /** The check that it passed. */
  command: string;
} | null> {
  const { commit } = await readWork(database, runId);
  if (commit?.check?.result !== "passed") return null;
  const { rows } = await database.query<{
    branch: string;
    title: string;
    firstCommit: string;
    command: string;
  }>(
    `select task.branch, task.title, check_result.command,
       (select commit from attempt where run_id = $1 and commit is not null
        order by started_at limit 1) as "firstCommit"
     from task join check_result on check_result.run_id = task.run_id and check_result.id = $2
     where task.run_id = $1 order by task.created_at limit 1`,
    [runId, commit.check.id],
  );
  const [found] = rows;
  if (!found) throw new Error(`Run ${runId} has no task`);
  return { ...found, commit: commit.hash };
}

/** Whether the log says that this commit reached GitHub. */
export async function isBranchPushed(
  database: Queryable,
  runId: string,
  commit: string,
): Promise<boolean> {
  const { rows } = await database.query(
    `select 1 from event where run_id = $1 and type = 'branch.pushed'
       and payload->>'commit' = $2 limit 1`,
    [runId, commit],
  );
  return rows.length > 0;
}

export async function readWaitingMessages(database: Queryable, runId: string): Promise<string[]> {
  const { rows } = await database.query<{ id: string }>(
    `select sent.payload->>'messageId' as id from event sent
     where sent.run_id = $1 and sent.type = 'steer.sent' and not exists (
       select 1 from event got where got.run_id = $1 and got.type = 'steer.delivered'
         and got.payload->>'messageId' = sent.payload->>'messageId')
     order by sent.seq`,
    [runId],
  );
  return rows.map((row) => row.id);
}

/** The messages that were in an attempt's instructions: those already sent when it was recorded. */
export async function readMessagesBefore(
  database: Queryable,
  runId: string,
  attemptId: string,
): Promise<string[]> {
  const { rows } = await database.query<{ id: string }>(
    `select sent.payload->>'messageId' as id from event sent
     where sent.run_id = $1 and sent.type = 'steer.sent' and sent.seq < (
       select seq from event where run_id = $1 and type = 'attempt.started' and attempt_id = $2)
     order by sent.seq`,
    [runId, attemptId],
  );
  return rows.map((row) => row.id);
}

export interface SentMessage {
  text: string;
  /** What it is about, if the person wrote it on the preview. Its details are untrusted. */
  element: PreviewElement | null;
}

/** Returns nothing when the run never had this message. */
export async function readMessage(
  database: Queryable,
  runId: string,
  messageId: string,
): Promise<SentMessage | undefined> {
  const { rows } = await database.query<SentMessage>(
    `select payload->>'text' as text, payload->'element' as element from event
     where run_id = $1 and type = 'steer.sent' and payload->>'messageId' = $2`,
    [runId, messageId],
  );
  return rows[0];
}

/** What the next agent has to go on. */
export interface Handoff {
  /**
   * Continues the newest transcript, unless that one could not be resumed, or a later agent changed
   * the code or asked something and has no transcript. One that left nothing is passed over.
   */
  transcript: TranscriptRef | null;
  /** What people wrote that is not in that transcript, oldest first. */
  messages: (SentMessage & { id: string; isDelivered: boolean })[];
}

export async function readHandoff(database: Queryable, runId: string): Promise<Handoff> {
  const newest = await database.query<{ transcript: TranscriptRef | null; started_at: Date }>(
    `select case when failure->>'code' = 'resume_failed' then null else transcript end as transcript,
       started_at
     from attempt
     where run_id = $1 and task_id is not null
       and (transcript is not null or commit is not null or failure->>'code' = 'resume_failed'
         or outcome in ('completed', 'needs_input'))
     order by started_at desc limit 1`,
    [runId],
  );
  const transcript = newest.rows[0]?.transcript ?? null;
  // An agent that crashed may have had a message and left no trace of it.
  const messages = await database.query<Handoff["messages"][number]>(
    `select sent.payload->>'messageId' as id, sent.payload->>'text' as text,
       sent.payload->'element' as element, exists (
       select 1 from event got where got.run_id = $1 and got.type = 'steer.delivered'
         and got.payload->>'messageId' = sent.payload->>'messageId') as "isDelivered"
     from event sent
     where sent.run_id = $1 and sent.type = 'steer.sent' and not exists (
       select 1 from event got
       join attempt on attempt.run_id = got.run_id and attempt.id = got.attempt_id
       where got.run_id = $1 and got.type = 'steer.delivered'
         and got.payload->>'messageId' = sent.payload->>'messageId'
         and attempt.started_at <= (
           select started_at from attempt
           where $2 and run_id = $1 and transcript is not null
           order by started_at desc limit 1))
     order by sent.seq`,
    [runId, transcript !== null],
  );
  return { transcript, messages: messages.rows };
}

/** The run has no brief yet. */
export class NoBriefError extends Error {
  override readonly name = "NoBriefError";
}

/** Briefs had no fixed shape before Artisan could draft them. */
export class OldBriefError extends Error {
  override readonly name = "OldBriefError";
}

function checkBrief(content: unknown): Brief {
  const { success, data } = briefSchema.safeParse(content);
  if (success) return data;
  throw new OldBriefError("This brief is from an older version of Artisan. Start a new run.");
}

/** The newest version of a run's brief. */
export async function readBrief(
  database: Queryable,
  runId: string,
): Promise<{ version: number; brief: Brief }> {
  const { rows } = await database.query<{ version: number; content: unknown }>(
    "select version, content from brief where run_id = $1 order by version desc limit 1",
    [runId],
  );
  const [row] = rows;
  if (row) return { version: row.version, brief: checkBrief(row.content) };
  await readRun(database, runId);
  throw new NoBriefError("The brief has not been drafted yet");
}

export async function readApprovedBrief(database: Queryable, runId: string): Promise<Brief> {
  const { rows } = await database.query<{ content: unknown }>(
    `select brief.content from run
     join brief on brief.run_id = run.id and brief.version = run.approved_brief_version
     where run.id = $1`,
    [runId],
  );
  if (!rows[0]) throw new Error(`Run ${runId} has no approved brief`);
  return checkBrief(rows[0].content);
}

/** What a person gave the run to start from. */
export async function readInputs(database: Queryable, runId: string): Promise<RunInput[]> {
  const { rows } = await database.query<{ inputs: RunInput[] }>(
    "select payload->'inputs' as inputs from event where run_id = $1 and type = 'run.created'",
    [runId],
  );
  if (!rows[0]) throw new UnknownRunError(`There is no run ${runId}`);
  return rows[0].inputs;
}

/** The attempts at drafting a run's brief. They belong to no task, because there is none yet. */
export async function readDrafts(
  database: Queryable,
  runId: string,
): Promise<{ count: number; last: { id: string; outcome: AttemptOutcome | null } | null }> {
  const { rows } = await database.query<{ id: string; outcome: AttemptOutcome | null }>(
    `select id, outcome from attempt where run_id = $1 and task_id is null
     order by started_at desc`,
    [runId],
  );
  return { count: rows.length, last: rows[0] ?? null };
}

export async function readCheckCommand(database: Queryable, runId: string): Promise<string> {
  const { rows } = await database.query<{ check_command: string }>(
    "select check_command from repo join run on run.repo_id = repo.id where run.id = $1",
    [runId],
  );
  if (!rows[0]) throw new Error(`There is no run ${runId}`);
  return rows[0].check_command;
}

/** How to start the repo's app, and the port it then listens on. Null if the repo has no preview. */
export async function readPreviewSettings(
  database: Queryable,
  runId: string,
): Promise<{ command: string; port: number } | null> {
  const { rows } = await database.query<{ command: string; port: number }>(
    `select preview_command as command, preview_port as port
     from repo join run on run.repo_id = repo.id
     where run.id = $1 and preview_command is not null`,
    [runId],
  );
  return rows[0] ?? null;
}

/** How often a check has failed since a person last approved or resumed the run. */
export async function countFailedChecks(database: Queryable, run: RunView): Promise<number> {
  const { rows } = await database.query<{ count: number }>(
    `select count(*)::int as count from event
     where run_id = $1 and seq > $2 and type = 'check.finished' and payload->>'result' = 'failed'`,
    [run.id, run.stretch],
  );
  return rows[0]?.count ?? 0;
}

/** Who made the request that is waiting, so that the pause or stop is recorded as theirs. */
export async function readRequester(database: Queryable, run: RunView): Promise<string> {
  const { rows } = await database.query<{ actor_id: string }>(
    `select actor_id from event where run_id = $1 and type = $2 order by seq desc limit 1`,
    [run.id, `run.${String(run.requested)}_requested`],
  );
  if (!rows[0]) throw new Error(`Run ${run.id} has no request`);
  return rows[0].actor_id;
}

/** When an agent began an action, if it ever did. */
export async function readActionStart(
  database: Queryable,
  runId: string,
  attemptId: string,
  actionId: string,
): Promise<Date | undefined> {
  const { rows } = await database.query<{ at: Date }>(
    `select at from event
     where run_id = $1 and attempt_id = $2 and type = 'agent.action_started'
       and payload->>'actionId' = $3
     order by seq desc limit 1`,
    [runId, attemptId, actionId],
  );
  return rows[0]?.at;
}

/** How many chunks of what an agent wrote are stored. */
export async function countAgentText(
  database: Queryable,
  runId: string,
  attemptId: string,
): Promise<number> {
  const { rows } = await database.query<{ count: number }>(
    `select coalesce(max(number), 0) as count from agent_text
     where run_id = $1 and attempt_id = $2`,
    [runId, attemptId],
  );
  return rows[0]?.count ?? 0;
}

/**
 * Saves how long an agent under way has been followed. The times of its events would not do, because
 * the server may have been down between two of them. This changes no state, so it has no event.
 */
export async function saveWorkedTime(
  tx: Transaction,
  runId: string,
  attemptId: string,
  workedMs: number,
): Promise<void> {
  await tx.query(
    `update attempt set worked_ms = $3 where run_id = $1 and id = $2 and finished_at is null`,
    [runId, attemptId, workedMs],
  );
}

/** Work that has started and not ended, according to the log. */
export interface UnfinishedWork {
  attempts: {
    id: string;
    taskId: string | null;
    branch: string | null;
    sandbox: SandboxRef | null;
    /** How long it had been followed when that was last saved. */
    workedMs: number;
  }[];
  checks: { id: string; sandbox: SandboxRef | null }[];
  /** Every sandbox still open, including those above. */
  sandboxes: SandboxRef[];
}

const SANDBOX = `jsonb_build_object(
  'provider', payload->>'provider', 'id', payload->>'sandboxId')`;

export async function readUnfinishedWork(
  database: Queryable,
  runId: string,
): Promise<UnfinishedWork> {
  const attempts = await database.query<UnfinishedWork["attempts"][number]>(
    `select attempt.id, task_id as "taskId", task.branch,
       (select ${SANDBOX} from event where run_id = $1 and type = 'sandbox.created'
          and attempt_id = attempt.id) as sandbox,
       coalesce(worked_ms, 0)::float8 as "workedMs"
     from attempt
     left join task on task.run_id = attempt.run_id and task.id = attempt.task_id
     where attempt.run_id = $1 and finished_at is null`,
    [runId],
  );
  const checks = await database.query<UnfinishedWork["checks"][number]>(
    `select id,
       (select ${SANDBOX} from event where run_id = $1 and type = 'sandbox.created'
          and payload->>'purpose' = 'checks' and at >= check_result.started_at) as sandbox
     from check_result where run_id = $1 and finished_at is null`,
    [runId],
  );
  const sandboxes = await database.query<{ provider: string; id: string }>(
    `select made.payload->>'provider' as provider, made.payload->>'sandboxId' as id
     from event made
     where made.run_id = $1 and made.type = 'sandbox.created' and not exists (
       select 1 from event ended where ended.run_id = $1 and ended.type = 'sandbox.ended'
         and ended.payload->>'sandboxId' = made.payload->>'sandboxId')
     order by made.seq`,
    [runId],
  );
  return { attempts: attempts.rows, checks: checks.rows, sandboxes: sandboxes.rows };
}

/**
 * Notes that a command is being applied, and returns whether this is the first time. Call it in the
 * same transaction as the command's own writes: a repeat waits for that one to end, and if it was
 * undone, so is the note.
 */
export async function noteCommand(transaction: Transaction, key: string): Promise<boolean> {
  const { rowCount } = await transaction.query(
    "insert into applied_command (key) values ($1) on conflict do nothing",
    [key],
  );
  return rowCount === 1;
}

/**
 * Saves content for events to point to, without known kinds of secret. Saving the same id again
 * changes nothing.
 *
 * `keepLast` keeps only that many bytes from the end. Leave the cutting to this: give it more than
 * that where there is more, because it cannot recognise a secret whose start is already gone.
 *
 * `isChecked` says that the caller has looked through all of it and found no secret. Use it only for
 * content so long that doing that here would hold up everything else.
 */
export async function saveArtifact(
  database: Queryable,
  runId: string,
  artifact: {
    id: string;
    mediaType: string;
    content: Uint8Array;
    keepLast?: number;
    isChecked?: boolean;
  },
): Promise<void> {
  const { id, mediaType, content, keepLast, isChecked = false } = artifact;
  // In latin1 every byte is one character and back, so content that is not text stays as it is.
  const cleaned = () =>
    Buffer.from(removeSecrets(Buffer.from(content).toString("latin1"), keepLast), "latin1");
  await database.query(
    `insert into artifact (run_id, id, media_type, content) values ($1, $2, $3, $4)
     on conflict (run_id, id) do nothing`,
    [runId, id, mediaType, isChecked ? Buffer.from(content) : cleaned()],
  );
}

export async function readArtifact(
  database: Queryable,
  runId: string,
  id: string,
): Promise<Uint8Array | undefined> {
  const { rows } = await database.query<{ content: Buffer }>(
    "select content from artifact where run_id = $1 and id = $2",
    [runId, id],
  );
  return rows[0]?.content;
}
