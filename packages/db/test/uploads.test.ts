import {
  findUploads,
  inTransaction,
  keepUploads,
  readArtifact,
  readKeptUpload,
  saveUpload,
} from "@artisan/db";
import { expect, it } from "vitest";

import { useDatabase } from "./test-database.ts";

const database = useDatabase();
const bytes = (text: string) => new TextEncoder().encode(text);
const upload = (id: string, text = "Hello") => ({
  ...{ id, name: `${id}.txt`, mediaType: "text/plain", content: bytes(text) },
});
const addRun = (id: string) =>
  database.pool.query(
    `insert into run (id, repo_id, status, limit_micro_usd, limit_minutes, limit_sandboxes,
       last_seq, created_at, updated_at)
     values ($1, 'repo-1', 'stopped', 1, 1, 1, 1, now(), now())`,
    [id],
  );
const keep = (runId: string, ids: string[]) =>
  inTransaction(database.pool, (tx) => keepUploads(tx, runId, ids));

it("saves an upload once, and gives every run a copy of its own", async () => {
  await saveUpload(database.pool, upload("a"));
  const again = { ...upload("a", "Something else"), mediaType: "image/png" };
  expect(await saveUpload(database.pool, again)).toEqual({ mediaType: "text/plain" });
  expect([...(await findUploads(database.pool, ["a", "b"]))]).toEqual([
    ["a", { mediaType: "text/plain", bytes: 5 }],
  ]);
  for (const runId of ["one", "two"]) {
    await addRun(runId);
    await keep(runId, ["a", "a"]);
    const { name, content } = await readKeptUpload(database.pool, runId, "a");
    expect([name, new TextDecoder().decode(content)]).toEqual(["a.txt", "Hello"]);
  }
  await expect(keep("one", ["b"])).rejects.toThrow("gone");
});

it("deletes uploads after a day, and not what runs keep", async () => {
  await saveUpload(database.pool, upload("old"));
  await addRun("keeps");
  await keep("keeps", ["old"]);
  await database.pool.query(
    "update upload set created_at = now() - interval '25 hours' where id = 'old'",
  );
  await saveUpload(database.pool, upload("new"));
  expect([...(await findUploads(database.pool, ["old", "new"])).keys()]).toEqual(["new"]);
  expect(await readArtifact(database.pool, "keeps", "old")).toBeDefined();
});
