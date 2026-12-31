import { Pool } from "pg";

import { databaseUrl, migrate } from "./index.ts";

const pool = new Pool({ connectionString: databaseUrl(), connectionTimeoutMillis: 5000 });
try {
  const applied = await migrate(pool);
  console.log(applied.length > 0 ? `Applied ${applied.join(", ")}` : "Already up to date");
} finally {
  await pool.end();
}
