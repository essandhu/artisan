import { migrate } from "@artisan/db";
import { expect, it } from "vitest";

import { useEmptyDatabase } from "./test-database.ts";

const database = useEmptyDatabase();

it("applies each migration once, even when two servers start together", async () => {
  const results = await Promise.all([migrate(database.pool), migrate(database.pool)]);
  expect(results.flat()).toEqual([
    "0001_runs.sql",
    "0002_attempt_failure.sql",
    "0003_budgets.sql",
    "0004_agent_text.sql",
    "0005_preview.sql",
    "0006_model_requests.sql",
    "0007_model_refusals.sql",
    "0008_repo_hosts.sql",
    "0009_lookups.sql",
    "0010_uploads.sql",
    "0011_repo_settings.sql",
  ]);
  expect(await migrate(database.pool)).toEqual([]);

  const tables = await database.pool.query<{ name: string }>(
    "select table_name as name from information_schema.tables where table_schema = 'public'",
  );
  expect(tables.rows.map((row) => row.name).sort()).toEqual([
    "agent_text",
    "applied_command",
    "artifact",
    "attempt",
    "brief",
    "check_result",
    "event",
    "model_refusal",
    "model_request",
    "month_limit",
    "repo",
    "run",
    "schema_migration",
    "task",
    "upload",
  ]);
});
