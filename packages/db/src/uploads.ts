import type { Queryable, Transaction } from "./transaction.ts";

/** An image or a file that a person gave. Known kinds of secret are gone from the text of one. */
export interface Upload {
  id: string;
  name: string;
  mediaType: string;
  content: Uint8Array;
}

/** The run was not given an image or a file with this id. */
export class NoUploadError extends Error {
  override readonly name = "NoUploadError";
}

/**
 * Keeps an upload for a day, and deletes those that are older. Saving the same id again changes
 * nothing. Returns the kind of the one that is kept.
 */
export async function saveUpload(
  database: Queryable,
  { id, name, mediaType, content }: Upload,
): Promise<{ mediaType: string }> {
  await database.query("delete from upload where created_at < now() - interval '1 day'");
  await database.query(
    `insert into upload (id, name, media_type, content) values ($1, $2, $3, $4)
     on conflict (id) do nothing`,
    [id, name, mediaType, Buffer.from(content)],
  );
  const { rows } = await database.query<{ mediaType: string }>(
    `select media_type as "mediaType" from upload where id = $1`,
    [id],
  );
  return rows[0] ?? { mediaType };
}

/** Returns which of these uploads are there, and their size. */
export async function findUploads(
  database: Queryable,
  ids: string[],
): Promise<Map<string, { mediaType: string; bytes: number }>> {
  const { rows } = await database.query<{ id: string; mediaType: string; bytes: number }>(
    `select id, media_type as "mediaType", octet_length(content) as bytes
     from upload where id = any($1)`,
    [ids],
  );
  return new Map(rows.map(({ id, ...upload }) => [id, upload]));
}

/** Copies uploads to a run, which keeps them. Another run may be made from the same ones. */
export async function keepUploads(
  transaction: Transaction,
  runId: string,
  ids: string[],
): Promise<void> {
  const { rowCount } = await transaction.query(
    `insert into artifact (run_id, id, media_type, name, content)
     select $1, id, media_type, name, content from upload where id = any($2)`,
    [runId, ids],
  );
  // One may have been deleted since it was found.
  if (rowCount !== new Set(ids).size) throw new Error("An upload is gone");
}

/** Reads one that a run keeps. */
export async function readKeptUpload(
  database: Queryable,
  runId: string,
  id: string,
): Promise<Upload> {
  const { rows } = await database.query<Upload>(
    `select id, name, media_type as "mediaType", content from artifact
     where run_id = $1 and id = $2 and name is not null`,
    [runId, id],
  );
  if (!rows[0]) throw new NoUploadError(`The run has no upload ${id}`);
  return rows[0];
}
