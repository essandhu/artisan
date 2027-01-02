import { setTimeout as delay } from "node:timers/promises";

import { Client } from "pg";

export interface OnlyOne {
  /** Lets another program in. */
  end(): Promise<void>;
}

/**
 * Two programs on one database would do each step of a run twice, so this is for only one at a
 * time. Postgres lets go of it when the connection ends, also after a crash. If that happens while
 * the program works on, such as when Postgres restarts, this takes it again. `onTaken` is called if
 * another program was faster, and then this one has to stop.
 */
export async function beTheOnlyOne(
  databaseUrl: string,
  onTaken: () => void,
  retryMs = 1000,
): Promise<OnlyOne> {
  const ending = new AbortController();
  const { signal } = ending;
  let held: Client | null = null;

  const take = async (): Promise<boolean> => {
    const client = new Client({ connectionString: databaseUrl, keepAlive: true });
    const connection = { isLost: false };
    client.on("error", ({ message }) => {
      console.error("Lost the connection that keeps a second program out:", message);
    });
    client.on("end", () => {
      connection.isLost = true;
      if (held !== client) return;
      held = null;
      if (!signal.aborted) void takeAgain();
    });
    try {
      await client.connect();
      const { rows } = await client.query<{ isOurs: boolean }>(
        `select pg_try_advisory_lock(hashtext('artisan real program')) as "isOurs"`,
      );
      if (connection.isLost) throw new Error("The connection ended at once");
      signal.throwIfAborted();
      if (rows[0]?.isOurs) {
        held = client;
        return true;
      }
    } catch (error) {
      await client.end().catch(() => undefined);
      throw error;
    }
    await client.end();
    return false;
  };
  const takeAgain = async () => {
    while (!signal.aborted) {
      const isOurs = await take().catch(() => null);
      if (isOurs) return;
      if (isOurs === false) {
        onTaken();
        return;
      }
      await delay(retryMs, undefined, { signal }).catch(() => undefined);
    }
  };

  if (!(await take())) {
    throw new Error("This program is already running on this database. Stop that one first.");
  }
  return {
    async end() {
      ending.abort();
      await held?.end();
    },
  };
}
