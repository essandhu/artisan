import { Client } from "pg";
import { expect, it, vi } from "vitest";

import { useEmptyDatabase } from "../../../packages/db/test/test-database.ts";
import { beTheOnlyOne } from "../dev/only-one.ts";

const database = useEmptyDatabase();

/** The connection that holds the lock. */
const holder = async () => {
  const { rows } = await database.pool.query<{ pid: number }>(
    `select pid from pg_locks where locktype = 'advisory' and granted
       and database = (select oid from pg_database where datname = current_database())`,
  );
  return rows[0]?.pid;
};
/** Ends that connection, as a restart of Postgres does. It may hold the lock for a moment longer. */
const loseIt = async () => {
  const pid = await holder();
  await database.pool.query("select pg_terminate_backend($1)", [pid]);
  return pid;
};

it("keeps a second program out, also after it lost its connection", async () => {
  const logged = vi.spyOn(console, "error").mockReturnValue();
  const onTaken = vi.fn();
  const first = await beTheOnlyOne(database.url, onTaken, 10);
  const startAnother = () => beTheOnlyOne(database.url, () => undefined, 10);
  await expect(startAnother()).rejects.toThrow("already running");

  const before = await loseIt();
  await vi.waitFor(async () => {
    const now = await holder();
    expect(now).toBeDefined();
    expect(now).not.toBe(before);
  });
  await expect(startAnother()).rejects.toThrow("already running");
  expect(onTaken).not.toHaveBeenCalled();

  // This one waits for it, and so gets it before the first can take it again.
  const faster = new Client({ connectionString: database.url });
  await faster.connect();
  const taking = faster.query("select pg_advisory_lock(hashtext('artisan real program'))");
  await vi.waitFor(async () => {
    const { rows } = await database.pool.query("select from pg_locks where not granted");
    expect(rows.length).toBeGreaterThan(0);
  });
  await loseIt();
  await taking;
  await vi.waitFor(() => {
    expect(onTaken).toHaveBeenCalledTimes(1);
  });
  await first.end();
  await faster.end();

  // Nobody has it now.
  await (await startAnother()).end();
  logged.mockRestore();
});
