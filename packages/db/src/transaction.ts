import type { ClientBase, Pool, QueryResult, QueryResultRow } from "pg";

/** What `Pool` and `Transaction` share, for code that only reads. */
export interface Queryable {
  query<R extends QueryResultRow>(sql: string, values?: unknown[]): Promise<QueryResult<R>>;
}

/**
 * One open transaction. Calls take turns, because locks do not hold back their own transaction and
 * two calls at once could overwrite each other. Once the transaction starts to end, new calls are
 * refused, so a late one cannot write outside it or in the next one on the same connection.
 */
export class Transaction implements Queryable {
  readonly #client: ClientBase;
  #lastTurn: Promise<unknown> = Promise.resolve();
  #ended = false;

  constructor(client: ClientBase) {
    this.#client = client;
  }

  query<R extends QueryResultRow>(sql: string, values?: unknown[]): Promise<QueryResult<R>> {
    return this.takeTurn((client) => client.query<R>(sql, values));
  }

  /**
   * Runs several queries with no other call in between. Inside `work`, use only the client it is
   * given: a call on this transaction would wait for `work` to end, and so never start.
   */
  async takeTurn<T>(work: (client: ClientBase) => Promise<T>): Promise<T> {
    if (this.#ended) throw new Error("This transaction has already ended");
    const start = () => work(this.#client);
    const turn = this.#lastTurn.then(start, start);
    this.#lastTurn = turn;
    return turn;
  }

  /** Waits until no calls are left, then refuses new ones. */
  async end(): Promise<void> {
    let waitedFor;
    do {
      waitedFor = this.#lastTurn;
      await waitedFor.catch(() => undefined);
    } while (waitedFor !== this.#lastTurn);
    this.#ended = true;
  }
}

/**
 * Runs `work` in a transaction. Everything it wrote is undone if it throws. It also fails if `work`
 * caught a database error and carried on, because Postgres then saves nothing.
 */
export async function inTransaction<T>(
  pool: Pool,
  work: (transaction: Transaction) => Promise<T>,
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
    const result = await runAndEnd(client, work);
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

/**
 * Runs `work` in a transaction that someone else opened and will commit or roll back, such as
 * DBOS's data source. Call it once in that transaction, around everything that writes.
 */
export async function joinTransaction<T>(
  client: ClientBase,
  work: (transaction: Transaction) => Promise<T>,
): Promise<T> {
  if (client.getTransactionStatus() !== "T") throw new Error("This needs an open transaction");
  const result = await runAndEnd(client, work);
  // Fails if `work` caught a database error, because the owner's commit would then save nothing.
  await client.query("select 1");
  return result;
}

async function runAndEnd<T>(client: ClientBase, work: (transaction: Transaction) => Promise<T>) {
  const transaction = new Transaction(client);
  try {
    return await work(transaction);
  } finally {
    await transaction.end();
  }
}
