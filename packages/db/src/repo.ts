import {
  hasSecret,
  removeSecretsFromJson,
  type LookupScope,
  type NewRepo,
  type RepoDetails,
  type RepoSettings,
  type RepoSummary,
  type RunStatus,
} from "@artisan/core";

import type { Queryable, Transaction } from "./transaction.ts";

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

export class UnknownRepoError extends Error {
  override readonly name = "UnknownRepoError";
}
/** The settings changed after the person last saw them. */
export class StaleRepoError extends Error {
  override readonly name = "StaleRepoError";
}
/** Unfinished work started from the main branch that the repo has now. */
export class BranchInUseError extends Error {
  override readonly name = "BranchInUseError";
}
export class RepoExistsError extends Error {
  override readonly name = "RepoExistsError";
}
/** Settings reach sandboxes and are kept for good, so one that holds a secret is not saved at all. */
export class SecretInSettingsError extends Error {
  override readonly name = "SecretInSettingsError";
}

export async function readRepoDetails(database: Queryable, repoId: string): Promise<RepoDetails> {
  const { rows } = await database.query<RepoDetails>(
    `select id, owner, name, version, jsonb_build_object(
         'defaultBranch', default_branch,
         'checkCommand', check_command,
         'preview', case when preview_command is not null
           then jsonb_build_object('command', preview_command, 'port', preview_port) end,
         'allowedHosts', allowed_hosts,
         'lookups', jsonb_build_object('sites', lookup_sites, 'isWholeWeb', lookup_whole_web,
           'perAttempt', lookups_per_attempt)) as settings
     from repo where id = $1`,
    [repoId],
  );
  const [repo] = rows;
  if (!repo) throw new UnknownRepoError("There is no repo with this id");
  return repo;
}

function refuseSecrets(settings: RepoSettings): void {
  const fields = Object.values({
    branch: settings.defaultBranch,
    check: settings.checkCommand,
    preview: settings.preview?.command ?? "",
  });
  const isChanged = JSON.stringify(removeSecretsFromJson(settings)) !== JSON.stringify(settings);
  if (isChanged || fields.some(hasSecret)) {
    throw new SecretInSettingsError(
      "These settings seem to hold a secret, such as a key or a password, so they were not saved. Agents can read them.",
    );
  }
}

const COLUMNS = `default_branch, check_command, preview_command, preview_port, allowed_hosts,
  lookup_sites, lookup_whole_web, lookups_per_attempt`;
const valuesOf = ({
  defaultBranch,
  checkCommand,
  preview,
  allowedHosts,
  lookups,
}: RepoSettings) => [
  ...[defaultBranch, checkCommand, preview?.command ?? null, preview?.port ?? null, allowedHosts],
  ...[lookups.sites, lookups.isWholeWeb, lookups.perAttempt],
];

/** Adds a repo, and returns its id, which is its full name. */
export async function addRepo(
  transaction: Transaction,
  { owner, name, settings }: NewRepo,
): Promise<string> {
  const id = repoIdOf({ owner, name });
  if (hasSecret(id)) throw new SecretInSettingsError("The name seems to hold a secret.");
  refuseSecrets(settings);
  const { rowCount } = await transaction.query(
    `insert into repo (id, owner, name, ${COLUMNS})
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) on conflict do nothing`,
    [id, owner, name, ...valuesOf(settings)],
  );
  if (rowCount === 0) throw new RepoExistsError(`${id} was added already`);
  return id;
}

/** People see it in a run, so it is the name that they know. */
export const repoIdOf = ({ owner, name }: Pick<NewRepo, "owner" | "name">): string =>
  `${owner}/${name}`;

/**
 * A run that is at work may be taking the code at this moment. A paused one has none any more, and
 * takes it anew unless it saved work. Before it is approved, a run has no code yet.
 */
async function hasBranchInUse(
  transaction: Transaction,
  unfinished: { id: string; status: RunStatus }[],
): Promise<boolean> {
  if (unfinished.some(({ status }) => status === "running" || status === "checking")) return true;
  const paused = unfinished.filter(({ status }) => status === "paused").map(({ id }) => id);
  // A query of its own, because what it reads can change while the one before waits for the locks.
  const { rows } = await transaction.query(
    "select 1 from attempt where run_id = any($1) and commit is not null limit 1",
    [paused],
  );
  return rows.length > 0;
}

/** Changes all settings of a repo, if nobody has changed any since `version`. */
export async function changeRepoSettings(
  transaction: Transaction,
  repoId: string,
  version: number,
  settings: RepoSettings,
): Promise<void> {
  refuseSecrets(settings);
  // Locked, so that none of them can be approved before this is saved.
  const { rows: unfinished } = await transaction.query<{ id: string; status: RunStatus }>(
    `select id, status from run where repo_id = $1 and status not in ('stopped', 'pull_request_open')
     order by id for update`,
    [repoId],
  );
  const now = await readRepoDetails(transaction, repoId);
  if (
    now.version === version &&
    now.settings.defaultBranch !== settings.defaultBranch &&
    (await hasBranchInUse(transaction, unfinished))
  ) {
    throw new BranchInUseError(
      `The main branch stays ${now.settings.defaultBranch} while a run in this repo is unfinished, because its work started from there. Let it finish or stop it, then change the branch. Nothing was saved.`,
    );
  }
  const { rowCount } = await transaction.query(
    `update repo set version = version + 1, (${COLUMNS}) = ($3, $4, $5, $6, $7, $8, $9, $10)
     where id = $1 and version = $2`,
    [repoId, version, ...valuesOf(settings)],
  );
  if (rowCount === 1) return;
  const { version: latest } = await readRepoDetails(transaction, repoId);
  throw new StaleRepoError(
    `This change is for version ${String(version)} of the settings, but the latest is ${String(latest)}`,
  );
}

/** Whether a run may still need this repo's code. A paused one does. */
export async function hasUnfinishedRun(database: Queryable, repoId: string): Promise<boolean> {
  const { rows } = await database.query(
    `select 1 from run where repo_id = $1 and status not in ('stopped', 'pull_request_open') limit 1`,
    [repoId],
  );
  return rows.length > 0;
}
