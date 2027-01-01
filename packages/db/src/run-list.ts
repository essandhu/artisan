import {
  titleOf,
  type PauseReason,
  type RunInput,
  type RunList,
  type RunStatus,
  type RunSummary,
} from "@artisan/core";

import { SPENT_BY_RUN } from "./budget.ts";
import { UnknownRunError, runExists } from "./run-view.ts";
import type { Queryable } from "./transaction.ts";

/** The newest runs, or those created before the run `before`. */
export async function listRuns(
  database: Queryable,
  { limit, before }: { limit: number; before?: string },
): Promise<RunList> {
  if (before !== undefined && !(await runExists(database, before))) {
    throw new UnknownRunError(`There is no run ${before}`);
  }
  const { rows } = await database.query<{
    id: string;
    repoId: string;
    repo: string;
    status: RunStatus;
    requested: RunSummary["requested"];
    createdAt: Date;
    limitMicroUsd: number;
    spentMicroUsd: number;
    title: string | null;
    inputs: RunInput[];
    pause: PauseReason | null;
    pullRequest: RunSummary["pullRequest"];
  }>(
    `select run.id, run.repo_id as "repoId", repo.owner || '/' || repo.name as repo, run.status,
       run.requested, run.created_at as "createdAt", run.limit_micro_usd::float8 as "limitMicroUsd",
       used.spent as "spentMicroUsd",
       (select content->>'title' from brief
          where run_id = run.id and version = run.latest_brief_version) as title,
       (select payload->'inputs' from event where run_id = run.id and seq = 1) as inputs,
       case when run.status = 'paused' then
         (select payload->>'reason' from event where run_id = run.id and type = 'run.paused'
            order by seq desc limit 1) end as pause,
       case when run.status = 'pull_request_open' then
         (select jsonb_build_object('number', payload->'number', 'url', payload->'url') from event
            where run_id = run.id and type = 'run.pull_request_opened'
            order by seq desc limit 1) end as "pullRequest"
     from run join repo on repo.id = run.repo_id, ${SPENT_BY_RUN}
     where $2::text is null
       or (run.created_at, run.id) < (select created_at, id from run before where id = $2)
     order by run.created_at desc, run.id desc limit $1`,
    [limit + 1, before ?? null],
  );
  return {
    runs: rows.slice(0, limit).map(({ inputs, title, createdAt, ...run }) => ({
      ...run,
      title: title ?? titleOf(inputs),
      createdAt: createdAt.toISOString(),
    })),
    hasMore: rows.length > limit,
  };
}
