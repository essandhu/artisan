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
