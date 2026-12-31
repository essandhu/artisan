import type { ClientBase, Pool } from "pg";

/**
 * Runs `work` in a transaction. Everything it wrote is undone if it throws. It also fails if `work`
 * caught a database error and carried on, because Postgres then saves nothing.
 */
export async function inTransaction<T>(
  pool: Pool,
  work: (client: ClientBase) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  // The pool stops listening while a client is in use, and an unheard error ends the process.
  const onConnectionError = (error: Error) => {
    broken = error;
  };
  client.on("error", onConnectionError);
  try {
    await client.query("begin");
    const result = await work(client);
    // After a failed query, Postgres answers a commit with a rollback and no error.
    const { command } = await client.query("commit");
    if (command !== "COMMIT") throw new Error("The transaction was rolled back, not committed");
    return result;
  } catch (error) {
    // A connection that cannot roll back may still be in the transaction, so the pool drops it.
    await client.query("rollback").catch((reason: unknown) => {
      broken = reason instanceof Error ? reason : new Error(String(reason));
    });
    throw error;
  } finally {
    client.off("error", onConnectionError);
    client.release(broken);
  }
}

/** Without a transaction, locks end at once and a failure leaves part of a write behind. */
export function requireTransaction(client: ClientBase): void {
  if (client.getTransactionStatus() !== "T") throw new Error("This needs an open transaction");
}
