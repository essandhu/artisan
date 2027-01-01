import type { Limits } from "@artisan/core";

import type { Queryable, Transaction } from "./transaction.ts";

/** Any fixed number works, as long as nothing else in this database locks the same one. */
const MONTH_LOCK = 7_203_119;

export interface Money {
  limitMicroUsd: number;
  spentMicroUsd: number;
  /**
   * Reserved by unfinished attempts and not spent yet. Also the most that requests to a model can
   * cost if they have not ended, because their harness may have been killed.
   */
  heldMicroUsd: number;
}

export interface RunBudget extends Money {
  limits: Limits;
  /**
   * How long attempts and checks have run. Time spent waiting for a person is not counted, and nor
   * is time when the server was down, once the work that it interrupted has ended.
   */
  workedMs: number;
  /** How many sandboxes the run has ever created. */
  sandboxes: number;
}

/** What neither spent nor held money has used up. */
export const moneyLeft = (money: Money): number =>
  Math.max(0, money.limitMicroUsd - money.spentMicroUsd - money.heldMicroUsd);

/**
 * An attempt has spent what was measured outside its sandbox, or what its agent reported if that is
 * more. So an agent that reports nothing is counted all the same.
 */
const MONEY = `
  coalesce(sum(spent), 0)::float8 as spent,
  coalesce(sum(greatest(unended,
    case when finished_at is null then reserved_micro_usd - spent else 0 end)), 0)::float8 as held`;
const ATTEMPTS = `
  (select attempt.*, greatest(spent_micro_usd, measured) as spent, unended
   from attempt, lateral (
     select coalesce(sum(micro_usd), 0) as measured,
       coalesce(sum(max_micro_usd) filter (where ended_at is null), 0) as unended
     from model_request
     where model_request.run_id = attempt.run_id and attempt_id = attempt.id
   ) model_use) attempt`;

/**
 * Makes everyone else who creates a run or reserves money wait until the transaction ends, so that
 * two of them cannot both take the last of the month. Call it before locking a run.
 */
export async function lockMonth(transaction: Transaction): Promise<void> {
  await transaction.query("select pg_advisory_xact_lock($1)", [MONTH_LOCK]);
}

/** Goes beside a table `run`, and gives what that run has spent. */
export const SPENT_BY_RUN = `
  lateral (select spent from (select ${MONEY} from ${ATTEMPTS} where run_id = run.id) money) used`;

/** An attempt counts towards the calendar month (UTC) that it started in. */
export async function readMonthBudget(database: Queryable): Promise<Money> {
  const { rows } = await database.query<{ limit: number; spent: number; held: number }>(
    `select (select micro_usd::float8 from month_limit order by id desc limit 1) as limit, ${MONEY}
     from ${ATTEMPTS}
     where started_at >= date_trunc('month', clock_timestamp(), 'UTC')`,
  );
  const [row] = rows;
  if (!row) throw new Error("The query returned no row");
  return { limitMicroUsd: row.limit, spentMicroUsd: row.spent, heldMicroUsd: row.held };
}

export async function readRunBudget(database: Queryable, runId: string): Promise<RunBudget> {
  const { rows } = await database.query<{
    micro_usd: number;
    minutes: number;
    sandbox_limit: number;
    spent: number;
    held: number;
    worked_ms: number;
    sandboxes: number;
  }>(
    `select run.limit_micro_usd::float8 as micro_usd, run.limit_minutes::float8 as minutes,
       run.limit_sandboxes::float8 as sandbox_limit, money.spent, money.held,
       (select coalesce(sum(coalesce(ms, extract(epoch from
            coalesce(finished_at, clock_timestamp()) - started_at) * 1000)), 0)::float8
          from (-- Without drafts. Each is one request with a time limit of its own.
                select started_at, finished_at, worked_ms as ms from attempt
                where run_id = $1 and role <> 'brief-writer'
                union all
                select started_at, finished_at, duration_ms from check_result where run_id = $1) work
       ) as worked_ms,
       (select count(*)::float8 from event
          where run_id = $1 and type = 'sandbox.created') as sandboxes
     from run, (select ${MONEY} from ${ATTEMPTS} where run_id = $1) money
     where run.id = $1`,
    [runId],
  );
  const [row] = rows;
  if (!row) throw new Error(`There is no run ${runId}`);
  return {
    limits: { microUsd: row.micro_usd, minutes: row.minutes, sandboxes: row.sandbox_limit },
    limitMicroUsd: row.micro_usd,
    spentMicroUsd: row.spent,
    heldMicroUsd: row.held,
    workedMs: row.worked_ms,
    sandboxes: row.sandboxes,
  };
}

/** Changes the limit for all runs together, from now on. */
export async function setMonthLimit(
  transaction: Transaction,
  microUsd: number,
  userId: string,
): Promise<void> {
  await transaction.query("insert into month_limit (micro_usd, set_by) values ($1, $2)", [
    microUsd,
    userId,
  ]);
}

/** Whether a warning about this limit was already given: for a month, by any run in that month. */
export async function wasWarned(
  database: Queryable,
  runId: string,
  scope: "run" | "month",
  limitMicroUsd: number,
): Promise<boolean> {
  const { rows } = await database.query(
    `select 1 from event
     where type = 'budget.warned' and payload->>'scope' = $2
       and (payload->>'limitMicroUsd')::float8 = $3
       and case when $2 = 'run' then run_id = $1
         else at >= date_trunc('month', clock_timestamp(), 'UTC') end
     limit 1`,
    [runId, scope, limitMicroUsd],
  );
  return rows.length > 0;
}
