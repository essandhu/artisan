import { Client } from "pg";

/** Makes a database next to this one if it is not there yet, so that its money is counted apart. */
export async function ownDatabase(databaseUrl: string, suffix: string): Promise<string> {
  const url = new URL(databaseUrl);
  const client = new Client({ connectionString: url.href, connectionTimeoutMillis: 5000 });
  const name = `${url.pathname.slice(1)}_${suffix}`;
  try {
    await client.connect();
    const { rowCount } = await client.query("select 1 from pg_database where datname = $1", [name]);
    if (rowCount === 0) await client.query(`create database ${client.escapeIdentifier(name)}`);
  } finally {
    await client.end();
  }
  url.pathname = `/${name}`;
  return url.href;
}
