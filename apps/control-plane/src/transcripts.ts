import { hasSecretInLong, type TranscriptRef, type TranscriptStore } from "@artisan/core";
import { readArtifact, saveArtifact, type Queryable } from "@artisan/db";

const MEDIA_TYPE = "application/jsonl";

/** `agentKey` in outside.ts makes these keys. */
function partsOf(idempotencyKey: string) {
  const end = idempotencyKey.lastIndexOf("/");
  if (end < 1) throw new Error("This is not the key of an agent");
  return { runId: idempotencyKey.slice(0, end), attemptId: idempotencyKey.slice(end + 1) };
}
const idOf = (attemptId: string) => `${attemptId}-transcript`;

/**
 * Keeps transcripts with the run that they belong to, under ids of the harness's own. So nothing
 * that a sandbox says can lead one run to another's.
 */
export class RunTranscripts implements TranscriptStore {
  readonly #database: Queryable;

  constructor(database: Queryable) {
    this.#database = database;
  }

  async save(idempotencyKey: string, content: Uint8Array): Promise<TranscriptRef | null> {
    const { runId, attemptId } = partsOf(idempotencyKey);
    // The API refuses a transcript that was changed, so one that holds a secret is not kept at all.
    // The next agent then starts afresh, with the brief, the code and every message.
    const text = Buffer.from(content).toString("latin1");
    if (await hasSecretInLong(text)) return null;
    const id = idOf(attemptId);
    const artifact = { id, mediaType: MEDIA_TYPE, content, isChecked: true };
    await saveArtifact(this.#database, runId, artifact);
    return { id, mediaType: MEDIA_TYPE };
  }

  async load(idempotencyKey: string, { id }: TranscriptRef): Promise<Uint8Array | null> {
    const { runId } = partsOf(idempotencyKey);
    // The run's other artifacts, such as logs, hold what an agent's code printed.
    if (!id.endsWith(idOf(""))) return null;
    return (await readArtifact(this.#database, runId, id)) ?? null;
  }
}
