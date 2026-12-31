import type { Transaction } from "@artisan/db";

/**
 * Runs one transaction as one step of a DBOS workflow. Its writes and DBOS's note that the step
 * finished are saved together, so after a crash it neither repeats nor is skipped.
 */
export type Transact = <T>(name: string, work: (tx: Transaction) => Promise<T>) => Promise<T>;
