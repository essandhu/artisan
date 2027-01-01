import type { LookupScope, RepoSummary } from "@artisan/core";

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

export interface LookupSettings {
  scope: LookupScope;
  /** How many questions each attempt may ask. None turns lookups off. */
  perAttempt: number;
}

/** Where questions of a run's agents may be looked up, and how many, as its repo's settings say. */
export async function readLookupSettings(
  database: Queryable,
  runId: string,
): Promise<LookupSettings> {
  const { rows } = await database.query<LookupScope & { perAttempt: number }>(
    `select lookup_sites as sites, lookup_whole_web as "isWholeWeb",
       lookups_per_attempt as "perAttempt"
     from repo join run on run.repo_id = repo.id where run.id = $1`,
    [runId],
  );
  const { perAttempt, ...scope } = rows[0] ?? { sites: [], isWholeWeb: false, perAttempt: 0 };
  return { scope, perAttempt };
}

/** Without a site or the whole web, there is nowhere to look, and agents cannot ask. */
export const canLookUp = ({ scope, perAttempt }: LookupSettings): boolean =>
  perAttempt > 0 && (scope.isWholeWeb || scope.sites.length > 0);

/** Every repo that a run can start in, by name. */
export async function listRepos(database: Queryable): Promise<RepoSummary[]> {
  const { rows } = await database.query<
    Omit<RepoSummary, "lookups"> & LookupScope & { perAttempt: number }
  >(
    `select id, owner, name, lookup_sites as sites, lookup_whole_web as "isWholeWeb",
       lookups_per_attempt as "perAttempt"
     from repo order by lower(owner), lower(name), id`,
  );
  return rows.map(({ sites, isWholeWeb, perAttempt, ...repo }) => {
    const scope = { sites, isWholeWeb };
    return { ...repo, lookups: canLookUp({ scope, perAttempt }) ? scope : null };
  });
}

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
