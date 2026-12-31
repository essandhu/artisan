import type { ModelLedger, TokenCounts } from "@artisan/core";

import type { Queryable } from "./transaction.ts";

/** Keeps what requests to a model cost in the database. `readRunBudget` counts it. */
export const modelLedger = (database: Queryable): ModelLedger => ({
  async start({ id, chargedTo: { runId, attemptId }, model, maxMicroUsd }) {
    await database.query(
      `insert into model_request (id, run_id, attempt_id, model, max_micro_usd)
       values ($1, $2, $3, $4, $5)`,
      [id, runId, attemptId, model, maxMicroUsd],
    );
  },
  async end(id, { microUsd, tokens }) {
    const { rowCount } = await database.query(
      `update model_request set micro_usd = $2, tokens = $3, ended_at = clock_timestamp()
       where id = $1 and ended_at is null`,
      [id, microUsd, tokens ?? null],
    );
    if (rowCount !== 1) throw new Error(`There is no unfinished request ${id} to a model`);
  },
});

export interface ModelUse {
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
  const { rows } = await database.query<{ spent: number; held: number } & TokenCounts>(
    `select coalesce(sum(micro_usd), 0)::float8 as spent,
       coalesce(sum(max_micro_usd) filter (where ended_at is null), 0)::float8 as held,
       ${(["input", "output", "cacheRead", "cacheWrite"] as const).map(total).join(", ")}
     from model_request where run_id = $1 and attempt_id = $2`,
    [runId, attemptId],
  );
  const [row] = rows;
  if (!row) throw new Error("The query returned no row");
  const { spent, held, ...tokens } = row;
  return { spentMicroUsd: spent, heldMicroUsd: held, tokens };
}
