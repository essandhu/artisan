import {
  agentTextChunkSchema,
  applyRunEvent,
  hasSecret,
  newRunEventSchema,
  removeSecrets,
  removeSecretsFromJson,
  runEventSchema,
  type ActiveStatus,
  type AgentTextChunk,
  type NewRunEvent,
  type RunEvent,
  type RunState,
  type RunStatus,
} from "@artisan/core";
import type { ClientBase, QueryResult } from "pg";

import type { Queryable, Transaction } from "./transaction.ts";

/** The brief changed after the person last saw it, so their approval or edit does not apply. */
export class StaleBriefError extends Error {
  override readonly name = "StaleBriefError";
}

/** A run cannot be paused or stopped while an agent or a check may still be working. */
export class UnfinishedWorkError extends Error {
  override readonly name = "UnfinishedWorkError";
}

/** Changing an id would break what refers to it, so one that looks like a secret is refused. */
export class SecretInIdError extends Error {
  override readonly name = "SecretInIdError";
}

/** Throws if an id, or an id in one of these objects, looks like a secret. */
export function refuseSecretIds(value: unknown, name = "id"): void {
  if (typeof value === "string" && /^id$|Id$/.test(name) && hasSecret(value)) {
    throw new SecretInIdError(`The ${name} looks like a secret, so it was refused`);
  }
  if (typeof value !== "object" || value === null) return;
  for (const [key, item] of Object.entries(value)) {
    refuseSecretIds(item, Array.isArray(value) ? name : key);
  }
}

/**
 * Records an event and every change that follows from it. This is the only way to change a run.
 *
 * Writers to the same run wait for each other until the transaction ends, so keep it short. In a
 * workflow, use `joinTransaction` in DBOS's data source: an event written in an ordinary DBOS step
 * can be recorded twice after a crash.
 *
 * Known kinds of secret are removed from its text first, because an event can never be changed.
 *
 * If this throws, it has undone its own writes, so the caller may catch the error and carry on.
 */
export async function recordRunEvent(
  transaction: Transaction,
  input: NewRunEvent,
): Promise<RunEvent> {
  refuseSecretIds(input);
  const event = newRunEventSchema.parse(removeSecretsFromJson(input));

  return transaction.takeTurn(async (client) => {
    await client.query("savepoint record_run_event");
    try {
      const recorded = await writeEvent(client, event);
      await client.query("release savepoint record_run_event");
      return recorded;
    } catch (error) {
      // This fails only if the connection is gone, which undoes everything anyway.
      await client.query("rollback to savepoint record_run_event").catch(() => undefined);
      throw error;
    }
  });
}

async function writeEvent(client: ClientBase, event: NewRunEvent): Promise<RunEvent> {
  const { runId } = event;

  const run = await lockRun(client, runId);
  const state = applyRunEvent(run?.state ?? null, event);
  if (run) checkBriefVersion(event, run.latestBrief);
  if (event.type === "run.paused" || event.type === "run.stopped") {
    await checkWorkEnded(client, runId, event.type);
  }

  const saved = run ? await updateRun(client, runId, state) : await insertRun(client, event, state);
  // Another writer created the run first. It is visible now, so this refuses the event.
  if (!saved) return writeEvent(client, event);

  const { seq, at } = saved;
  await applyToTables(client, event, at);
  await client.query(
    `insert into event
       (run_id, seq, at, actor_kind, actor_id, task_id, attempt_id, type, version, payload)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      runId,
      seq,
      at,
      event.actor.kind,
      event.actor.id,
      event.taskId,
      event.attemptId,
      event.type,
      event.version,
      event.payload,
    ],
  );
  return { ...event, seq, at: at.toISOString() };
}

/**
 * Saves a brief's content as the run's next version and returns that version. Record
 * `run.brief_ready` or `brief.edited` with it in the same transaction. Known kinds of secret are
 * removed from it first, because a version can never be changed.
 */
export async function saveBrief(
  transaction: Transaction,
  runId: string,
  content: Record<string, unknown>,
): Promise<number> {
  // Turned into JSON first, as it will be stored, so that no text is hidden in a date or a class.
  const cleaned = removeSecretsFromJson(JSON.parse(JSON.stringify(content)));
  return transaction.takeTurn(async (client) => {
    // The lock makes two editors take turns, so the second one's edit is refused as stale.
    await lockRun(client, runId);
    const { rows } = await client.query<{ version: number }>(
      `insert into brief (run_id, version, content)
       select $1, coalesce(max(version), 0) + 1, $2 from brief where run_id = $1
       returning version`,
      [runId, cleaned],
    );
    return only(rows).version;
  });
}

/** Returns a run's events after `afterSeq`, in order. */
export async function readRunEvents(
  database: Queryable,
  runId: string,
  afterSeq = 0,
): Promise<RunEvent[]> {
  const { rows } = await database.query<EventRow>(
    "select * from event where run_id = $1 and seq > $2 order by seq",
    [runId, afterSeq],
  );
  return rows.map(toEvent);
}

const toEvent = (row: EventRow): RunEvent =>
  runEventSchema.parse({
    runId: row.run_id,
    seq: row.seq,
    at: row.at.toISOString(),
    actor: { kind: row.actor_kind, id: row.actor_id },
    ...(row.task_id !== null && { taskId: row.task_id }),
    ...(row.attempt_id !== null && { attemptId: row.attempt_id }),
    type: row.type,
    version: row.version,
    payload: row.payload,
  });

/**
 * Stores some of what an agent wrote, after the newest event of the run. Storing a chunk with the
 * same number again changes nothing. Known kinds of secret are removed first, but the caller must
 * have looked for those that are split between chunks, with `SecretStream`.
 */
export async function recordAgentText(
  transaction: Transaction,
  runId: string,
  { attemptId, number, text }: { attemptId: string; number: number; text: string },
): Promise<void> {
  await transaction.takeTurn(async (client) => {
    // Taking turns with whoever writes events gives each chunk a fixed place among them.
    await lockRun(client, runId);
    await client.query(
      `insert into agent_text (run_id, after_seq, part, attempt_id, number, at, text)
       select $1, last_seq, 1 + (
           select coalesce(max(part), 0) from agent_text where run_id = $1 and after_seq = last_seq
         ), $2, $3, clock_timestamp(), $4
       from run where id = $1
       on conflict (run_id, attempt_id, number) do nothing`,
      [runId, attemptId, number, removeSecrets(text)],
    );
  });
}

/** A place in a run's feed: after this event, and after this many of the chunks that follow it. */
export interface FeedPosition {
  seq: number;
  part: number;
}

export type FeedItem = { event: RunEvent } | { text: AgentTextChunk };

/**
 * Returns a run's events and what its agents wrote, in order, from after this position. Nothing can
 * turn up later at a position before one that was returned.
 */
export async function readRunFeed(
  database: Queryable,
  runId: string,
  { seq, part }: FeedPosition,
): Promise<FeedItem[]> {
  // One query, because two would see the run at two moments, and miss what was written in between.
  const { rows } = await database.query<(EventRow & { text: null }) | TextRow>(
    `select run_id, seq, 0 as part, at, actor_kind, actor_id, task_id, attempt_id, type, version,
       payload, null as text
     from event where run_id = $1 and seq > $2
     union all
     select run_id, after_seq, part, at, null, null, null, attempt_id, null, null, null, text
     from agent_text where run_id = $1 and (after_seq, part) > ($2, $3)
     order by seq, part`,
    [runId, seq, part],
  );
  return rows.map((row) =>
    row.text === null
      ? { event: toEvent(row) }
      : {
          text: agentTextChunkSchema.parse({
            attemptId: row.attempt_id,
            afterSeq: row.seq,
            part: row.part,
            at: row.at.toISOString(),
            text: row.text,
          }),
        },
  );
}

interface TextRow {
  seq: number;
  at: Date;
  part: number;
  attempt_id: string;
  text: string;
}

interface EventRow {
  run_id: string;
  seq: number;
  at: Date;
  actor_kind: string;
  actor_id: string;
  task_id: string | null;
  attempt_id: string | null;
  type: string;
  version: number;
  payload: unknown;
}

interface RunRow {
  status: RunStatus;
  requested: "pause" | "stop" | null;
  resume_to: ActiveStatus | null;
  latest_brief_version: number | null;
}

/** Makes other writers to this run wait until the transaction ends. */
async function lockRun(client: ClientBase, runId: string) {
  const { rows } = await client.query<RunRow>(
    `select status, requested, resume_to, latest_brief_version
     from run where id = $1 for update`,
    [runId],
  );
  const row = rows[0];
  return row && { state: toState(row), latestBrief: row.latest_brief_version };
}

function toState({ status, requested, resume_to }: RunRow): RunState {
  switch (status) {
    case "drafting":
    case "running":
    case "checking":
      return { status, requested };
    case "paused":
      if (resume_to === null) throw new Error("A paused run has no state to resume to");
      return { status, resumeTo: resume_to };
    default:
      return { status };
  }
}

const stateColumns = (state: RunState) => [
  state.status,
  "requested" in state ? state.requested : null,
  "resumeTo" in state ? state.resumeTo : null,
];

function checkBriefVersion(event: NewRunEvent, latest: number | null) {
  const seen =
    event.type === "run.approved"
      ? event.payload.briefVersion
      : event.type === "brief.edited"
        ? event.payload.replaces
        : latest;
  if (seen !== latest) {
    throw new StaleBriefError(
      `${event.type} is for brief version ${String(seen)}, but the latest is ${String(latest)}`,
    );
  }
}

async function checkWorkEnded(client: ClientBase, runId: string, type: string) {
  const { rows } = await client.query<{ id: string }>(
    `select id from attempt where run_id = $1 and finished_at is null
     union all select id from check_result where run_id = $1 and finished_at is null limit 1`,
    [runId],
  );
  if (rows[0]) throw new UnfinishedWorkError(`${type} came before ${rows[0].id} had ended`);
}

interface Saved {
  seq: number;
  at: Date;
}

// Both read the clock after waiting for other writers, so times follow the order of `seq`.
// `now()` would give the time the transaction began.

async function insertRun(client: ClientBase, event: NewRunEvent, state: RunState) {
  if (event.type !== "run.created") throw new Error("Only run.created can create a run");
  const { repoId, limits } = event.payload;
  const { rows } = await client.query<Saved>(
    `insert into run (id, repo_id, status, requested, resume_to,
       limit_micro_usd, limit_minutes, limit_sandboxes, last_seq, created_at, updated_at)
     select $1, $2, $3, $4, $5, $6, $7, $8, 1, clock_timestamp(), clock_timestamp()
     on conflict (id) do nothing
     returning last_seq as seq, updated_at as at`,
    [
      event.runId,
      repoId,
      ...stateColumns(state),
      limits.microUsd,
      limits.minutes,
      limits.sandboxes,
    ],
  );
  return rows[0];
}

async function updateRun(client: ClientBase, runId: string, state: RunState) {
  const { rows } = await client.query<Saved>(
    `update run set status = $2, requested = $3, resume_to = $4,
       last_seq = last_seq + 1, updated_at = clock_timestamp()
     where id = $1
     returning last_seq as seq, updated_at as at`,
    [runId, ...stateColumns(state)],
  );
  return only(rows);
}

/** Copies the facts an event carries into the tables that hold the current state. */
async function applyToTables(client: ClientBase, event: NewRunEvent, at: Date): Promise<void> {
  const { runId } = event;

  switch (event.type) {
    case "run.brief_ready":
    case "brief.edited": {
      const version =
        event.type === "brief.edited" ? event.payload.version : event.payload.briefVersion;
      await client.query("update run set latest_brief_version = $2 where id = $1", [
        runId,
        version,
      ]);
      return;
    }

    case "run.approved":
      await client.query("update run set approved_brief_version = $2 where id = $1", [
        runId,
        event.payload.briefVersion,
      ]);
      await setLimits(client, runId, event.payload.limits);
      return;

    case "run.limits_changed":
      await setLimits(client, runId, event.payload.limits);
      return;

    case "task.created": {
      const { title, branch } = event.payload;
      await client.query(
        "insert into task (run_id, id, title, branch, created_at) values ($1, $2, $3, $4, $5)",
        [runId, event.taskId, title, branch, at],
      );
      return;
    }

    case "attempt.started": {
      const { role, model, reservedMicroUsd, minutes } = event.payload;
      await client.query(
        `insert into attempt
           (run_id, id, task_id, role, model, reserved_micro_usd, limit_minutes, started_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [runId, event.attemptId, event.taskId, role, model, reservedMicroUsd, minutes, at],
      );
      return;
    }

    case "attempt.finished": {
      const { outcome, commit, transcript, question, failure, workedMs } = event.payload;
      const result = await client.query(
        `update attempt set finished_at = $3, outcome = $4, commit = $5, transcript = $6,
           question = $7, failure = $8, worked_ms = $9
         where run_id = $1 and id = $2 and finished_at is null`,
        [runId, event.attemptId, at, outcome, commit, transcript, question, failure, workedMs],
      );
      requireOne(result, `Run ${runId} has no unfinished attempt ${event.attemptId}`);
      return;
    }

    // Costs are running totals, so a repeated or late report must not lower one.
    case "spend.recorded": {
      const { totalMicroUsd, tokens } = event.payload;
      const result = await client.query(
        `update attempt set
           tokens = case when $3 >= spent_micro_usd then $4 else tokens end,
           spent_micro_usd = greatest(spent_micro_usd, $3)
         where run_id = $1 and id = $2`,
        [runId, event.attemptId, totalMicroUsd, tokens],
      );
      requireOne(result, `Run ${runId} has no attempt ${event.attemptId}`);
      return;
    }

    case "check.started": {
      const { checkId, command, commit } = event.payload;
      await client.query(
        `insert into check_result (run_id, id, command, commit, started_at)
         values ($1, $2, $3, $4, $5)`,
        [runId, checkId, command, commit, at],
      );
      return;
    }

    case "check.finished": {
      const { checkId, result, exitCode, durationMs, log } = event.payload;
      const updated = await client.query(
        `update check_result set finished_at = $3, result = $4, exit_code = $5, duration_ms = $6,
           log = $7
         where run_id = $1 and id = $2 and finished_at is null`,
        [runId, checkId, at, result, exitCode, durationMs, log],
      );
      requireOne(updated, `Run ${runId} has no unfinished check ${checkId}`);
      return;
    }

    // The rest change only the run's state, or nothing outside the log.
    default:
      return;
  }
}

async function setLimits(
  client: ClientBase,
  runId: string,
  limits: { microUsd: number; minutes: number; sandboxes: number },
) {
  await client.query(
    `update run set limit_micro_usd = $2, limit_minutes = $3, limit_sandboxes = $4
     where id = $1`,
    [runId, limits.microUsd, limits.minutes, limits.sandboxes],
  );
}

function requireOne(result: QueryResult, problem: string) {
  if (result.rowCount !== 1) throw new Error(problem);
}

function only<T>(rows: T[]): T {
  const row = rows[0];
  if (row === undefined) throw new Error("The query returned no row");
  return row;
}
