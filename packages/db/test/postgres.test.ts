import { Client } from "pg";
import { expect, it } from "vitest";

import { databaseUrl } from "@artisan/db";

it("reaches a real Postgres 18 (start it with `pnpm db:up`)", async () => {
  const client = new Client({ connectionString: databaseUrl(), connectionTimeoutMillis: 5000 });
  try {
    await client.connect();
    const result = await client.query<{ major: number }>(
      "select current_setting('server_version_num')::int / 10000 as major",
    );
    expect(result.rows).toEqual([{ major: 18 }]);
  } finally {
    await client.end();
  }
});
