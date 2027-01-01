import {
  hasHeldSecretInLong,
  hasSecretInLong,
  type TranscriptRef,
  type TranscriptStore,
} from "@artisan/core";
import { readArtifact, saveArtifact, type Queryable } from "@artisan/db";

/** More than a model can read. Looking through this much for secrets takes several seconds. */
const MAX_TEXT = 10_000_000;
/** How the SDK writes an image or PDF that an agent opened, by the first bytes of each kind. */
const FILE = /"(?:data|base64)":"(?=JVBERi0|iVBORw0KGgo|\/9j\/|R0lGOD|UklGR)/g;

/**
 * Leaves out images and PDFs, because in so much base64 something often looks like a secret by
 * chance. Everything else can go on after each.
 */
async function withoutFiles(text: string): Promise<string> {
  const kept: string[] = [];
  let from = 0;
  for (const { 0: name, index } of text.matchAll(FILE)) {
    const start = index + name.length;
    const end = text.indexOf('"', start);
    if (end < 0 || /[^A-Za-z0-9+/=]/.test(text.slice(start, end))) continue;
    kept.push(text.slice(from, start));
    from = end;
    await new Promise((resolve) => setImmediate(resolve));
  }
  kept.push(text.slice(from));
  return kept.join("");
}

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
    const whole = Buffer.from(content).toString("latin1");
    if (await hasHeldSecretInLong(whole)) return null;
    const text = await withoutFiles(whole);
    if (text.length > MAX_TEXT || (await hasSecretInLong(text))) return null;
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
