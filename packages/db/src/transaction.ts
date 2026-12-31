import type { ClientBase, Pool } from "pg";

const turns = new WeakMap<ClientBase, Promise<unknown>>();

/**
 * Runs `work` in an open transaction, after earlier calls for the same client have ended. Locks do
 * not hold back their own transaction, so without this two calls could overwrite each other.
 */
export function inTurn<T>(client: ClientBase, work: () => Promise<T>): Promise<T> {
  const start = () => {
    requireTransaction(client);
    return work();
  };
  const turn = (turns.get(client) ?? Promise.resolve()).then(start, start);
  turns.set(client, turn);
  return turn;
}

/** Waits for calls that are still going, so that none of them writes after the transaction. */
const allTurns = async (client: ClientBase) => {
  await turns.get(client)?.catch(() => undefined);
};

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
    await allTurns(client);
    // After a failed query, Postgres answers a commit with a rollback and no error.
    const { command } = await client.query("commit");
    if (command !== "COMMIT") throw new Error("The transaction was rolled back, not committed");
    return result;
  } catch (error) {
    await allTurns(client);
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
function requireTransaction(client: ClientBase): void {
  if (client.getTransactionStatus() !== "T") throw new Error("This needs an open transaction");
}
