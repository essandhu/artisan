import { RunTranscripts } from "@artisan/control-plane";
import { holdSecrets } from "@artisan/core";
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

/** What the Agent SDK keeps when an agent opens a PDF. This one looks like a secret by chance. */
const opened = (size: number) => {
  const pdf = ["JVBERi0xLjQK/AKIA", "QWERTYUIOPASDFGH/", "aB3d".repeat(size / 4), "=="].join("");
  const source = { type: "base64", media_type: "application/pdf", data: pdf };
  const content = [{ type: "document", source }];
  const toolUseResult = { type: "pdf", file: { filePath: "/tmp/a.pdf", base64: pdf } };
  return JSON.stringify({ message: { role: "user", content }, toolUseResult });
};

it("keeps one with large files in it, which can look like secrets by chance", async () => {
  const text = `${opened(8_000_000)}\n${opened(400)}\n`;
  const ref = await transcripts().save("run-2/attempt-5", bytes(text));
  expect((await load("run-2/attempt-6", ref?.id ?? "")) === text).toBe(true);
});

it("keeps one with any kind of image in it", async () => {
  const starts = {
    png: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00],
    jpeg: [0xff, 0xd8, 0xff],
    gif: [...Buffer.from("GIF89a")],
    webp: [...Buffer.from("RIFF\xff\xff\xff\x00WEBP", "latin1")],
  };
  for (const [kind, start] of Object.entries(starts)) {
    const data = `${Buffer.from(start).toString("base64")}/AKIAQWERTYUIOPASDFGH/aB3`;
    const line = JSON.stringify({ source: { type: "base64", data }, file: { base64: data } });
    const ref = await transcripts().save(`run-2/attempt-${kind}`, bytes(line));
    expect([kind, ref?.id]).toEqual([kind, `attempt-${kind}-transcript`]);
  }
});

it("still finds a secret beside a file, or where only the name says that there is one", async () => {
  for (const [id, text] of [
    ["attempt-7", `${opened(400)}\n${JSON.stringify({ text: everySecret })}`],
    ["attempt-8", JSON.stringify({ data: everySecret })],
    ["attempt-9", JSON.stringify({ data: `JVBERi0 ${everySecret}` })],
  ] as const) {
    expect([id, await transcripts().save(`run-2/${id}`, bytes(text))]).toEqual([id, null]);
  }
});

it("finds the harness's own keys in a file too", async () => {
  const key = `not-real-${"k4".repeat(16)}`;
  holdSecrets([key]);
  const data = Buffer.from(`%PDF-1.4\n(The key is ${key}.) Tj`).toString("base64");
  const line = JSON.stringify({ source: { type: "base64", data } });
  expect(await transcripts().save("run-2/attempt-11", bytes(line))).toBeNull();
});

it("keeps none with more text than it can look through in a few seconds", async () => {
  expect(await transcripts().save("run-2/attempt-10", bytes("a b ".repeat(2_500_001)))).toBeNull();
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
