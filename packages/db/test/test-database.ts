import { randomUUID } from "node:crypto";

import { databaseUrl, migrate } from "@artisan/db";
import { Client, Pool } from "pg";
import { afterAll, beforeAll } from "vitest";

const admin = async (sql: string) => {
  const client = new Client({ connectionString: databaseUrl(), connectionTimeoutMillis: 5000 });
  try {
    await client.connect();
    await client.query(sql);
  } finally {
    await client.end();
  }
};

/** Gives a test file its own empty database, so files can run side by side. */
export function useEmptyDatabase(): { readonly url: string; readonly pool: Pool } {
  const name = `artisan_test_${randomUUID().replaceAll("-", "")}`;
  const url = new URL(databaseUrl());
  url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: url.href, max: 20 });

  // The pool can report itself closed before its connections are, and dropping the database then
  // ends them. Any other lost connection still fails the tests.
  let closing = false;
  pool.on("error", (error: Error & { code?: string }) => {
    if (!closing || error.code !== "57P01") throw error;
  });

  beforeAll(() => admin(`create database ${name}`));
  afterAll(async () => {
    closing = true;
    await pool.end();
    await admin(`drop database ${name} with (force)`);
  });
  return { url: url.href, pool };
}

/** The same, with the tables in place and a repo called `repo-1`. */
export function useDatabase() {
  const database = useEmptyDatabase();
  beforeAll(async () => {
    await migrate(database.pool);
    await database.pool.query(
      `insert into repo (id, owner, name, default_branch, check_command)
       values ('repo-1', 'acme', 'app', 'main', 'pnpm check')`,
    );
  });
  return database;
}
