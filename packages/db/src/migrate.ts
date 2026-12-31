import { readdir, readFile } from "node:fs/promises";

import type { Pool } from "pg";

import { inTransaction } from "./transaction.ts";

const folder = new URL("../migrations/", import.meta.url);

/** Any fixed number works, as long as nothing else in this database locks the same one. */
const MIGRATION_LOCK = 7_203_118;

/**
 * Applies the files in `migrations/` that this database does not have yet, in name order, and
 * returns their names. Either all of them apply or none do. Never edit a file once it is merged:
 * add a new one.
 */
export async function migrate(pool: Pool): Promise<string[]> {
  const files = (await readdir(folder)).filter((name) => name.endsWith(".sql")).sort();

  return inTransaction(pool, async (transaction) => {
    await transaction.query("select pg_advisory_xact_lock($1)", [MIGRATION_LOCK]);
    await transaction.query(
      `create table if not exists schema_migration (
         name text primary key,
         applied_at timestamptz not null default now()
       )`,
    );
    const { rows } = await transaction.query<{ name: string }>("select name from schema_migration");
    const applied = new Set(rows.map((row) => row.name));
    const pending = files.filter((name) => !applied.has(name));

    for (const name of pending) {
      await transaction.query(await readFile(new URL(name, folder), "utf8"));
      await transaction.query("insert into schema_migration (name) values ($1)", [name]);
    }
    return pending;
  });
}
