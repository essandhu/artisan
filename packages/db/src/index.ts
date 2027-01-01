export * from "./budget.ts";
export * from "./lookups.ts";
export { migrate } from "./migrate.ts";
export * from "./model-use.ts";
export * from "./repo.ts";
export {
  readRunEvents,
  readRunFeed,
  recordAgentText,
  recordRunEvent,
  refuseSecretIds,
  saveBrief,
  SecretInIdError,
  StaleBriefError,
  UnfinishedWorkError,
  type FeedItem,
  type FeedPosition,
} from "./run-log.ts";
export * from "./run-list.ts";
export * from "./run-view.ts";
export * from "./uploads.ts";
export { inTransaction, joinTransaction, type Queryable, type Transaction } from "./transaction.ts";

/** Matches the database in compose.yaml. */
const LOCAL_DATABASE_URL = "postgres://artisan:artisan@127.0.0.1:54329/artisan";

/** Returns `DATABASE_URL`, or the local Compose database when it is unset or empty. */
export function databaseUrl(env: Record<string, string | undefined> = process.env): string {
  return env["DATABASE_URL"] || LOCAL_DATABASE_URL;
}
