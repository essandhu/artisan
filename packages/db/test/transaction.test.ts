import { inTransaction } from "@artisan/db";
import { expect, it } from "vitest";

import { useDatabase } from "./test-database.ts";

const { pool } = useDatabase();

const addRepo = (id: string) =>
  [
    "insert into repo (id, owner, name, default_branch, check_command) values ($1, $1, $1, 'main', 'x')",
    [id],
  ] as const;
const repos = async (id: string) =>
  (await pool.query("select id from repo where id = $1", [id])).rowCount;

it("fails when the work hid a database error, because nothing was saved", async () => {
  const work = inTransaction(pool, async (client) => {
    const [sql, values] = addRepo("hidden");
    await client.query(sql, [...values]);
    await client.query(sql, [...values]).catch(() => "ignored");
    return "done";
  });
  await expect(work).rejects.toThrow(/rolled back/);
  expect(await repos("hidden")).toBe(0);
});

it.each(["between queries", "during a query"])(
  "rejects when the connection is lost %s, and the pool still works",
  async (when) => {
    const work = inTransaction(pool, async (client) => {
      const { rows } = await client.query<{ pid: number }>("select pg_backend_pid() as pid");
      const kill = () => pool.query("select pg_terminate_backend($1)", [rows[0]?.pid]);
      if (when === "during a query") {
        await Promise.all([client.query("select pg_sleep(20)"), kill()]);
      } else {
        const lost = new Promise((resolve) => client.once("end", resolve));
        await kill();
        await lost;
        await client.query("select 1");
      }
    });
    await expect(work).rejects.toThrow();
    expect(
      await inTransaction(pool, async (client) => (await client.query("select 1")).rowCount),
    ).toBe(1);
  },
);
