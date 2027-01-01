import type { LookupScope } from "@artisan/core";

import type { Queryable } from "./transaction.ts";

export interface RepoView {
  id: string;
  owner: string;
  name: string;
  defaultBranch: string;
}

/** The sites that an agent may reach while it works for a run, as its repo's settings list them. */
export async function readAllowedHosts(database: Queryable, runId: string): Promise<string[]> {
  const { rows } = await database.query<{ hosts: string[] }>(
    "select allowed_hosts as hosts from repo join run on run.repo_id = repo.id where run.id = $1",
    [runId],
  );
  return rows[0]?.hosts ?? [];
}

/** Where questions of a run's agents may be looked up, as its repo's settings say. */
export async function readLookupScope(database: Queryable, runId: string): Promise<LookupScope> {
  const { rows } = await database.query<LookupScope>(
    `select lookup_sites as sites, lookup_whole_web as "isWholeWeb"
     from repo join run on run.repo_id = repo.id where run.id = $1`,
    [runId],
  );
  return rows[0] ?? { sites: [], isWholeWeb: false };
}

/** Without a site or the whole web, there is nowhere to look, and agents cannot ask. */
export const canLookUp = ({ sites, isWholeWeb }: LookupScope): boolean =>
  isWholeWeb || sites.length > 0;

export async function readRepo(database: Queryable, repoId: string): Promise<RepoView> {
  const { rows } = await database.query<RepoView>(
    `select id, owner, name, default_branch as "defaultBranch" from repo where id = $1`,
    [repoId],
  );
  const [repo] = rows;
  if (!repo) throw new Error(`There is no repo ${repoId}`);
  return repo;
}

/** Whether a run may still need this repo's code. A paused one does. */
export async function hasUnfinishedRun(database: Queryable, repoId: string): Promise<boolean> {
  const { rows } = await database.query(
    `select 1 from run where repo_id = $1 and status not in ('stopped', 'pull_request_open') limit 1`,
    [repoId],
  );
  return rows.length > 0;
}
