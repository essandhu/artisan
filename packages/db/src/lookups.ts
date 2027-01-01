import { type LookupResult } from "@artisan/core";
import type { Pool } from "pg";

import { recordRunEvent } from "./run-log.ts";
import { inTransaction, type Queryable, type Transaction } from "./transaction.ts";

interface Lookup {
  runId: string;
  attemptId: string;
  lookupId: string;
}

const actor = { kind: "system", id: "lookups" } as const;

/**
 * Records a question, unless its attempt is over or has asked `most` already. `repeat` means that it
 * was recorded before, with its result if it has one.
 */
export const beginLookup = (
  database: Pool,
  { runId, attemptId, lookupId }: Lookup,
  question: string,
  most: number,
): Promise<"begun" | "ended" | "too_many" | { repeat: LookupResult | null }> =>
  inTransaction(database, async (tx) => {
    // Questions of a run take turns, so that two at once cannot both be the last one allowed.
    await tx.query("select 1 from run where id = $1 for update", [runId]);
    const before = await readResult(tx, runId, lookupId);
    if (before) return { repeat: before.result };
    const { rows } = await tx.query<{ is_over: boolean; asked: number }>(
      `select finished_at is not null as is_over,
         (select count(*)::int from event
          where run_id = $1 and attempt_id = $2 and type = 'lookup.asked') as asked
       from attempt where run_id = $1 and id = $2`,
      [runId, attemptId],
    );
    const [attempt] = rows;
    if (!attempt) throw new Error(`Run ${runId} has no attempt ${attemptId}`);
    if (attempt.is_over) return "ended";
    if (attempt.asked >= most) return "too_many";
    const payload = { lookupId, question };
    await recordRunEvent(tx, {
      ...{ type: "lookup.asked", version: 1, runId, attemptId, actor, payload },
    });
    return "begun";
  });

/** Records how a question ended, and returns what was recorded. Only the first result counts. */
export const finishLookup = (
  database: Pool,
  { runId, attemptId, lookupId }: Lookup,
  result: LookupResult,
): Promise<LookupResult> =>
  inTransaction(database, async (tx) => {
    await tx.query("select 1 from run where id = $1 for update", [runId]);
    const before = await readResult(tx, runId, lookupId);
    if (before?.result) return before.result;
    const payload = { lookupId, result };
    const event = await recordRunEvent(tx, {
      ...{ type: "lookup.finished", version: 1, runId, attemptId, actor, payload },
    });
    if (event.type !== "lookup.finished") throw new Error("Another event was recorded");
    return event.payload.result;
  });

/**
 * The lookups of a run that never ended, or ended without a count of what they used. Each counts only
 * as what was held for it, and may have cost far more. They have the same ids in `model_request`.
 */
export async function readLookupsOfUnknownCost(
  database: Queryable,
  runId: string,
): Promise<string[]> {
  const { rows } = await database.query<{ id: string }>(
    `select id from model_request
     where run_id = $1 and starts_with(id, 'lookup-')
       and (ended_at is null or (tokens is null and micro_usd > 0))`,
    [runId],
  );
  return rows.map(({ id }) => id);
}

/**
 * Ends the lookups of an attempt that have been open for longer than `ageMs`, whose harness was killed
 * or could not save what they cost. What was held for them then counts as spent, so that it is in the
 * budget that people see.
 */
export async function endLostLookups(
  database: Queryable,
  { runId, attemptId }: Pick<Lookup, "runId" | "attemptId">,
  ageMs: number,
): Promise<void> {
  await database.query(
    `update model_request set micro_usd = max_micro_usd, ended_at = clock_timestamp()
     where run_id = $1 and attempt_id = $2 and starts_with(id, 'lookup-') and ended_at is null
       and started_at <= clock_timestamp() - $3 * interval '1 millisecond'`,
    [runId, attemptId, ageMs],
  );
}

/** The same for one lookup, if nobody is at work on it any more. */
export async function endLostLookup(database: Queryable, lookupId: string): Promise<void> {
  await database.query(
    `update model_request set micro_usd = max_micro_usd, ended_at = clock_timestamp()
     where id = $1 and ended_at is null`,
    [lookupId],
  );
}

/** What counts for one lookup. Nothing if it never reached the reader. */
export async function readLookupCost(
  database: Queryable,
  lookupId: string,
): Promise<{ microUsd: number; isEstimate?: true } | null> {
  const { rows } = await database.query<{ microUsd: number; is_known: boolean }>(
    `select coalesce(micro_usd, max_micro_usd)::float8 as "microUsd",
       ended_at is not null and (tokens is not null or micro_usd = 0) as is_known
     from model_request where id = $1`,
    [lookupId],
  );
  const [row] = rows;
  if (!row) return null;
  return { microUsd: row.microUsd, ...(!row.is_known && { isEstimate: true }) };
}

/** Nothing if there is no such question. */
async function readResult(tx: Transaction, runId: string, lookupId: string) {
  const { rows } = await tx.query<{ result: LookupResult | null }>(
    `select payload->'result' as result from event
     where run_id = $1 and type in ('lookup.asked', 'lookup.finished')
       and payload->>'lookupId' = $2
     order by seq desc limit 1`,
    [runId, lookupId],
  );
  return rows[0];
}
