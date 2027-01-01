import type { ModelLedger, TokenCounts } from "@artisan/core";
import type { Pool } from "pg";

import { inTransaction, type Queryable } from "./transaction.ts";

/** Keeps what requests to a model cost in the database. `readRunBudget` counts it. */
export function modelLedger(database: Pool): ModelLedger {
  /** Requests under way. Any other that has not ended is from a harness that was killed. */
  const open = new Set<string>();
  return {
    start: ({ id, chargedTo: { runId, attemptId }, model, maxMicroUsd, isLookup }) =>
      inTransaction(database, async (tx) => {
        // Every change to a run locks it before its attempts. Saving a request needs the run too, so
        // taking it later could leave both sides waiting for each other. A shared lock would let new
        // requests in ahead of a change that waits, so a program could hold up a pause.
        await tx.query("select 1 from run where id = $1 for no key update", [runId]);
        // Requests of one attempt take turns, so that two of them cannot both use the last of it.
        const { rows } = await tx.query<{ model: string; reserved: number; is_over: boolean }>(
          `select model, reserved_micro_usd::float8 as reserved, finished_at is not null as is_over
         from attempt where run_id = $1 and id = $2 for no key update`,
          [runId, attemptId],
        );
        const [attempt] = rows;
        if (!attempt) throw new Error(`Run ${runId} has no attempt ${attemptId}`);
        // Read after the lock is held, so that it includes the request before this one.
        // In one query, because a request can end between two. Waiting frees only what is held by
        // requests that can still end.
        const { rows: uses } = await tx.query<{ used: number; can_be_freed: number }>(
          `select coalesce(sum(case when ended_at is null then max_micro_usd else micro_usd end), 0)
             ::float8 as used,
             coalesce(sum(max_micro_usd) filter (where ended_at is null and id = any($3)), 0)
             ::float8 as can_be_freed
           from model_request where run_id = $1 and attempt_id = $2`,
          [runId, attemptId, [...open]],
        );
        const { used, can_be_freed: canBeFreed } = uses[0] ?? { used: 0, can_be_freed: 0 };
        const leftMicroUsd = Math.max(0, attempt.reserved - used + canBeFreed);
        const refuse = (reason: "other_model" | "ended" | "over_limit" | "wait") =>
          ({ isAllowed: false, reason, leftMicroUsd }) as const;
        if (attempt.is_over) return refuse("ended");
        if (attempt.model !== model && !isLookup) return refuse("other_model");
        if (maxMicroUsd > leftMicroUsd) return refuse("over_limit");
        if (maxMicroUsd > leftMicroUsd - canBeFreed) return refuse("wait");
        await tx.query(
          `insert into model_request (id, run_id, attempt_id, model, max_micro_usd)
         values ($1, $2, $3, $4, $5)`,
          [id, runId, attemptId, model, maxMicroUsd],
        );
        open.add(id);
        return { isAllowed: true } as const;
      }),
    async refuse({ chargedTo: { runId, attemptId }, maxMicroUsd }) {
      await database.query(
        `insert into model_refusal (run_id, attempt_id, max_micro_usd)
       values ($1, $2, $3) on conflict do nothing`,
        [runId, attemptId, maxMicroUsd],
      );
    },
    async end(id, { microUsd, tokens }) {
      const { rowCount } = await database
        .query(
          `update model_request set micro_usd = $2, tokens = $3, ended_at = clock_timestamp()
           where id = $1 and ended_at is null`,
          [id, microUsd, tokens ?? null],
        )
        // Only now, because until then its highest cost is still held.
        .finally(() => open.delete(id));
      if (rowCount !== 1) throw new Error(`There is no unfinished request ${id} to a model`);
    },
  };
}

export interface ModelUse {
  /** Whether it has asked a model anything. */
  isMeasured: boolean;
  /** What the requests that have ended cost. */
  spentMicroUsd: number;
  /** The most that the others can cost, whether they are under way or were never finished. */
  heldMicroUsd: number;
  /** Leaves out requests that were cut off. */
  tokens: TokenCounts;
}

/** What an attempt used of its model, as measured outside its sandbox. */
export async function readModelUse(
  database: Queryable,
  runId: string,
  attemptId: string,
): Promise<ModelUse> {
  const total = (name: keyof TokenCounts) =>
    `coalesce(sum((tokens->>'${name}')::bigint), 0)::float8 as "${name}"`;
  const { rows } = await database.query<
    { is_measured: boolean; spent: number; held: number } & TokenCounts
  >(
    `select count(*) > 0 as is_measured, coalesce(sum(micro_usd), 0)::float8 as spent,
       coalesce(sum(max_micro_usd) filter (where ended_at is null), 0)::float8 as held,
       ${(["input", "output", "cacheRead", "cacheWrite"] as const).map(total).join(", ")}
     from model_request where run_id = $1 and attempt_id = $2`,
    [runId, attemptId],
  );
  const [row] = rows;
  if (!row) throw new Error("The query returned no row");
  const { is_measured: isMeasured, spent, held, ...tokens } = row;
  return { isMeasured, spentMicroUsd: spent, heldMicroUsd: held, tokens };
}

/** Whether an attempt has requests that began after this time and have not ended. */
export async function hasOpenRequests(
  database: Queryable,
  runId: string,
  attemptId: string,
  since: Date,
): Promise<boolean> {
  const { rowCount } = await database.query(
    `select 1 from model_request
     where run_id = $1 and attempt_id = $2 and ended_at is null and started_at >= $3 limit 1`,
    [runId, attemptId, since],
  );
  return rowCount === 1;
}

export interface AttemptSpending extends ModelUse {
  /** What the log says so far, which may come from the agent itself. */
  recordedMicroUsd: number;
  /** The most that a request could have cost that did not fit in the attempt's limit, if any. */
  refusedMicroUsd: number | null;
  /** Whether nothing more can be spent, because a request was refused or everything is used. */
  isAtLimit: boolean;
}

/** What an attempt has spent as far as it was measured, and whether it has reached its limit. */
export async function readAttemptSpending(
  database: Queryable,
  runId: string,
  attemptId: string,
): Promise<AttemptSpending> {
  const { rows } = await database.query<{
    recorded: number;
    reserved: number;
    refused: number | null;
  }>(
    `select spent_micro_usd::float8 as recorded, reserved_micro_usd::float8 as reserved,
       max_micro_usd::float8 as refused
     from attempt left join model_refusal on model_refusal.run_id = attempt.run_id
       and attempt_id = attempt.id
     where attempt.run_id = $1 and attempt.id = $2`,
    [runId, attemptId],
  );
  const [row] = rows;
  if (!row) throw new Error(`Run ${runId} has no attempt ${attemptId}`);
  const use = await readModelUse(database, runId, attemptId);
  return {
    ...use,
    recordedMicroUsd: row.recorded,
    refusedMicroUsd: row.refused,
    isAtLimit: row.refused !== null || (use.isMeasured && use.spentMicroUsd >= row.reserved),
  };
}
