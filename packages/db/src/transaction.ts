import type { ClientBase, Pool } from "pg";

/** Runs `work` in a transaction. Everything it wrote is undone if it throws. */
export async function inTransaction<T>(
  pool: Pool,
  work: (client: ClientBase) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query("begin");
    const result = await work(client);
    await client.query("commit");
    return result;
  } catch (error) {
    // A connection that cannot roll back may still be in the transaction, so the pool drops it.
    await client.query("rollback").catch((reason: unknown) => {
      broken = reason instanceof Error ? reason : new Error(String(reason));
    });
    throw error;
  } finally {
    client.release(broken);
  }
}

/** Without a transaction, locks end at once and a failure leaves part of a write behind. */
export function requireTransaction(client: ClientBase): void {
  if (client.getTransactionStatus() !== "T") throw new Error("This needs an open transaction");
}
