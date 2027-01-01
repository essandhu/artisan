import type { ApiAddresses, Commands, RepoSummary, UploadInput } from "@artisan/core";

const READ_MS = 10_000;
/** An upload of 5 MB to this machine is quick, but the machine can be busy. */
const SEND_MS = 60_000;

/** Its message is written for the person who asked. Anything else is a lost connection or a bug. */
export class StartRefusedError extends Error {
  override readonly name = "StartRefusedError";
}

/** Refusals whose own message tells a person what to do. */
const TOLD = ["unsupported_input", "unknown_upload", "unknown_repo", "month_limit"];

async function answerOf<T>(response: Response): Promise<T> {
  if (response.ok) return (await response.json()) as T;
  const { error } = (await response.json()) as { error: { code: string; message: string } };
  if (TOLD.includes(error.code)) {
    throw new StartRefusedError(error.message.replace(/(?<![.!?])$/, "."));
  }
  throw new Error(error.message);
}

export const readRepos = async (api: ApiAddresses): Promise<RepoSummary[]> =>
  answerOf(
    await fetch(`${api.url}/repos`, { cache: "no-store", signal: AbortSignal.timeout(READ_MS) }),
  );

/** `id` is the idempotency key, so the same upload can be tried again. */
export const uploadFile = async (api: ApiAddresses, id: string, file: File): Promise<UploadInput> =>
  answerOf(
    await fetch(`${api.url}/uploads?name=${encodeURIComponent(file.name)}`, {
      method: "POST",
      // The control plane goes by what is in the file.
      headers: { "content-type": "application/octet-stream", "idempotency-key": id },
      body: file,
      signal: AbortSignal.timeout(SEND_MS),
    }),
  );

/** `runId` is the idempotency key, so a run is created once, however often this is sent. */
export const createRun = async (
  api: ApiAddresses,
  runId: string,
  run: Commands["create"],
): Promise<{ runId: string }> =>
  answerOf(
    await fetch(`${api.url}/runs`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": runId },
      body: JSON.stringify(run),
      signal: AbortSignal.timeout(SEND_MS),
    }),
  );
