import type { Queryable } from "./transaction.ts";

export interface RepoView {
  id: string;
  owner: string;
  name: string;
  defaultBranch: string;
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
