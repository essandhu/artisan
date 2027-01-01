import {
  IMAGE_TYPES,
  InputError,
  numbered,
  removeSecrets,
  removeSecretsInLong,
  type BriefMaterial,
  type FileInput,
  type InputSource,
  type NumberedMaterial,
  type RunInput,
} from "@artisan/core";
import {
  findUploads,
  keepUploads,
  readArtifact,
  readInputs,
  readKeptUpload,
  readRepo,
  readRun,
  saveArtifact,
  type Queryable,
  type Transaction,
  type Upload,
} from "@artisan/db";

import { plainText } from "./problem.ts";

/** The input is of a kind, a size or a repo that a run cannot start from. */
export class UnsupportedInputError extends Error {
  override readonly name = "UnsupportedInputError";
}

/** An upload was never there, or was deleted after a day. */
export class UnknownUploadError extends Error {
  override readonly name = "UnknownUploadError";
}

export const MAX_UPLOAD_BYTES = 5_000_000;
/** All of a run's uploads are in memory together while its brief is drafted. */
const MAX_RUN_BYTES = 20_000_000;
/** As many as a brief can name. */
const MAX_SOURCES = 200;
const MAX_NAME = 200;
/** Several times more characters than any draft has room for. */
const MAX_ISSUE_LENGTH = 1_000_000;
const PDF = "application/pdf";
const TEXT = "text/plain";

/** Outside the repo, so that an agent's work never includes what its brief was made from. */
const SANDBOX_FOLDER = "/tmp/artisan-inputs";
const EXTENSIONS: Record<string, string> = {
  ...{ "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" },
  [PDF]: "pdf",
};

/**
 * Goes by what is in a file, because a browser only guesses its kind from its name. Secrets are
 * removed from text. Nothing can find them in an image or a PDF.
 */
export async function toUpload(id: string, name: string, bytes: Uint8Array): Promise<Upload> {
  if (bytes.length > MAX_UPLOAD_BYTES) {
    throw new UnsupportedInputError("An image or a file can have up to 5 MB");
  }
  const mediaType = kindOf(bytes);
  const upload = { id, name: cleanName(name), mediaType };
  if (mediaType !== TEXT) return { ...upload, content: bytes };
  const text = await removeSecretsInLong(readText(bytes));
  return { ...upload, content: new TextEncoder().encode(text) };
}

function kindOf(bytes: Uint8Array): string {
  const start = Buffer.from(bytes.subarray(0, 12)).toString("latin1");
  if (start.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (start.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (/^GIF8[79]a/.test(start)) return "image/gif";
  if (start.startsWith("RIFF") && start.endsWith("WEBP")) return "image/webp";
  if (start.startsWith("%PDF-")) return PDF;
  return TEXT;
}

function readText(bytes: Uint8Array): string {
  let text = "";
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    // Said below.
  }
  if (text.trim() === "" || text.includes("\0")) {
    throw new UnsupportedInputError(
      bytes.length === 0
        ? "The file is empty"
        : "Artisan can read PNG, JPEG, WebP and GIF images, PDFs, and plain text in UTF-8. This file is none of them, or has nothing in it.",
    );
  }
  return text;
}

/** Only the last part of a path, on one line. Secrets go first, because a slash can be part of one. */
function cleanName(name: string): string {
  const last = removeSecrets(name).split(/[/\\]/).at(-1) ?? "";
  const line = last.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim();
  return line === "" ? "A file without a name" : plainText(line, MAX_NAME);
}

/** Which kind of input an upload is. */
export const inputKindOf = (mediaType: string): "image" | "file" =>
  IMAGE_TYPES.includes(mediaType) ? "image" : "file";

const uploadsIn = (inputs: RunInput[]) =>
  inputs.flatMap((input) => (input.kind === "image" || input.kind === "file" ? [input] : []));

/** Fails unless a run of this repo can start from these. */
export async function checkInputs(
  database: Queryable,
  repoId: string,
  inputs: RunInput[],
): Promise<void> {
  const { owner, name } = await readRepo(database, repoId);
  for (const input of inputs) {
    if (input.kind !== "github-issue") continue;
    // GitHub does not tell capital letters from small ones in names.
    if (input.repo.toLowerCase() !== `${owner}/${name}`.toLowerCase()) {
      throw new UnsupportedInputError(
        `A run can only start from an issue of its own repo, which is ${owner}/${name}`,
      );
    }
  }
  const uploads = uploadsIn(inputs);
  const found = await findUploads(
    database,
    uploads.map(({ artifact }) => artifact.id),
  );
  let bytes = 0;
  for (const { kind, artifact } of uploads) {
    const upload = found.get(artifact.id);
    if (!upload) {
      throw new UnknownUploadError("An image or a file is not there any more. Upload it again.");
    }
    if (upload.mediaType !== artifact.mediaType || inputKindOf(upload.mediaType) !== kind) {
      throw new UnsupportedInputError(
        "An image or a file is not of the kind that it is said to be",
      );
    }
    bytes += upload.bytes;
  }
  if (bytes > MAX_RUN_BYTES) {
    throw new UnsupportedInputError("All images and files of a run together can have up to 20 MB");
  }
}

/** Keeps a run's uploads with it. Call it in the transaction that creates the run. */
export const keepInputs = (tx: Transaction, runId: string, inputs: RunInput[]): Promise<void> =>
  keepUploads(
    tx,
    runId,
    uploadsIn(inputs).map(({ artifact }) => artifact.id),
  );

/** Reads what runs were given. */
export class RunInputs {
  readonly #database: Queryable;
  readonly #issues: InputSource<"github-issue">;

  constructor(database: Queryable, issues: InputSource<"github-issue">) {
    this.#database = database;
    this.#issues = issues;
  }

  /**
   * Returns what a run was given, in the order that its brief counts the sources in. An issue is
   * fetched once and then kept, because people can change it, and the agent must get what the
   * brief was drafted from.
   */
  async read(runId: string): Promise<NumberedMaterial[]> {
    const inputs = await readInputs(this.#database, runId);
    const material: BriefMaterial[] = [];
    let typed = 0;
    for (const input of inputs) {
      if (input.kind === "text") {
        typed++;
        const label = typed === 1 ? "What you typed" : `What you typed (${String(typed)})`;
        material.push({
          ...{ source: { kind: "text", label }, trust: "user" },
          content: { type: "text", text: input.text },
        });
      } else if (input.kind === "github-issue") {
        material.push(...(await this.#readIssue(runId, input)));
      } else {
        const upload = await readKeptUpload(this.#database, runId, input.artifact.id);
        material.push({
          ...{ source: { kind: input.kind, label: upload.name }, trust: "outside" },
          content: contentOf(upload),
        });
      }
    }
    if (material.length > MAX_SOURCES) {
      throw new InputError(
        "unusable",
        `This run was given ${String(material.length)} things, where each comment of an issue counts as one. A brief can be drafted from at most ${String(MAX_SOURCES)}. Stop this run, and start another with less.`,
      );
    }
    return numbered(material);
  }

  async #readIssue(
    runId: string,
    input: Extract<RunInput, { kind: "github-issue" }>,
  ): Promise<BriefMaterial[]> {
    const id = `issue-${String(input.number)}`;
    const kept = async () => {
      const content = await readArtifact(this.#database, runId, id);
      return content && (JSON.parse(new TextDecoder().decode(content)) as BriefMaterial[]);
    };
    const before = await kept();
    if (before) return before;
    const { repoId } = await readRun(this.#database, runId);
    const { owner, name } = await readRepo(this.#database, repoId);
    const loaded = await this.#issues.load({ ...input, repo: `${owner}/${name}` });
    const lengths = loaded.map(({ content }) =>
      content.type === "text" ? content.text.length : 0,
    );
    // Before anything else is done with it, because anyone who can comment can make it long.
    if (lengths.reduce((sum, length) => sum + length, 0) > MAX_ISSUE_LENGTH) {
      throw new InputError(
        "unusable",
        `Issue #${String(input.number)} and its comments are too long to draft a brief from. Stop this run, and start another with the parts that matter.`,
      );
    }
    const cleaned: BriefMaterial[] = [];
    for (const { source, trust, content } of loaded) {
      cleaned.push({
        ...{ source: { ...source, label: removeSecrets(source.label) }, trust },
        content:
          content.type === "text"
            ? { type: "text", text: await removeSecretsInLong(content.text) }
            : content,
      });
    }
    await saveArtifact(this.#database, runId, {
      ...{ id, mediaType: "application/json", isChecked: true },
      content: new TextEncoder().encode(JSON.stringify(cleaned)),
    });
    // Another try may have been first.
    return (await kept()) ?? [];
  }
}

function contentOf({ mediaType, content: bytes }: Upload): BriefMaterial["content"] {
  if (mediaType === TEXT) return { type: "text", text: new TextDecoder().decode(bytes) };
  return { type: mediaType === PDF ? "pdf" : "image", mediaType, bytes };
}

/**
 * Where an agent finds a source that was an image or a file. Nothing in the path is from outside,
 * except an ending of a few plain letters.
 */
export function pathOf({ id, source, content }: NumberedMaterial): string | undefined {
  if (source.kind !== "image" && source.kind !== "file") return undefined;
  const ending =
    content.type === "text"
      ? (/\.([a-z0-9]{1,10})$/i.exec(source.label)?.[1]?.toLowerCase() ?? "txt")
      : EXTENSIONS[content.mediaType];
  return `${SANDBOX_FOLDER}/${id}.${ending ?? "bin"}`;
}

/** The originals, as files for an agent's sandbox. */
export const toFiles = (sources: NumberedMaterial[]): FileInput[] =>
  sources.flatMap((one) => {
    const path = pathOf(one);
    if (path === undefined) return [];
    const { content } = one;
    return [
      {
        path,
        content: content.type === "text" ? new TextEncoder().encode(content.text) : content.bytes,
      },
    ];
  });
