import { RunTranscripts } from "@artisan/control-plane";
import { inTransaction, recordRunEvent, saveArtifact } from "@artisan/db";
import { beforeAll, expect, it } from "vitest";

import { everySecret } from "../../../packages/core/test/secrets.ts";
import { useDatabase } from "../../../packages/db/test/test-database.ts";

const database = useDatabase();
const transcripts = () => new RunTranscripts(database.pool);
const bytes = (text: string) => new TextEncoder().encode(text);
const load = async (key: string, id: string) => {
  const content = await transcripts().load(key, { id, mediaType: "application/jsonl" });
  return content && Buffer.from(content).toString();
};

beforeAll(async () => {
  await database.pool.query(
    `insert into repo (id, owner, name, default_branch, check_command)
     values ('repo', 'acme', 'repo', 'main', 'true')`,
  );
  for (const runId of ["run-1", "run-2"]) {
    await inTransaction(database.pool, (tx) =>
      recordRunEvent(tx, {
        ...{ type: "run.created", version: 1, runId, actor: { kind: "user", id: "erick" } },
        payload: {
          repoId: "repo",
          inputs: [{ kind: "text", text: "x" }],
          limits: { microUsd: 1_000_000, minutes: 60, sandboxes: 8 },
        },
      }),
    );
  }
});

it("gives a transcript to a later agent of the same run, and keeps the first one saved", async () => {
  const ref = await transcripts().save("run-1/attempt-1", bytes("é 1\n"));
  expect(ref).toEqual({ id: "attempt-1-transcript", mediaType: "application/jsonl" });
  expect(await transcripts().save("run-1/attempt-1", bytes("other"))).toEqual(ref);
  expect(await load("run-1/attempt-2", "attempt-1-transcript")).toBe("é 1\n");
});

it("refuses a transcript of another run", async () => {
  await transcripts().save("run-1/attempt-3", bytes("private"));
  expect(await load("run-2/attempt-1", "attempt-3-transcript")).toBeNull();
});

it("refuses what is not a transcript", async () => {
  await saveArtifact(database.pool, "run-1", {
    ...{ id: "check-1-log", mediaType: "text/plain", content: bytes("log") },
  });
  expect(await load("run-1/attempt-2", "check-1-log")).toBeNull();
});

it("keeps none that holds a secret, because it could not be used with the secret removed", async () => {
  expect(await transcripts().save("run-2/attempt-1", bytes(`x ${everySecret}`))).toBeNull();
  expect(await load("run-2/attempt-2", "attempt-1-transcript")).toBeNull();
});

it("lets everything else go on while it looks through a long one", async () => {
  const line = `${JSON.stringify({ text: "const total = items.map((item) => item.price);" })}\n`;
  let turns = 0;
  const timer = setInterval(() => turns++, 1);
  const ref = await transcripts().save("run-2/attempt-3", bytes(line.repeat(15_000)));
  clearInterval(timer);
  expect(turns).toBeGreaterThan(10);
  expect(await load("run-2/attempt-4", ref?.id ?? "")).toHaveLength(line.length * 15_000);
});
