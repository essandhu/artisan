import type { ApiAddresses } from "@artisan/core";

const READ_MS = 10_000;
/** An upload of 5 MB to this machine is quick, but the machine can be busy. */
const SEND_MS = 60_000;

/** Its message is written for the person who asked. Anything else is a lost connection or a bug. */
export class RefusedError extends Error {
  override readonly name = "RefusedError";
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** Refusals whose own message tells a person what to do. */
const TOLD = [
  ...["unsupported_input", "unknown_upload", "unknown_repo", "month_limit"],
  ...["secret_in_settings", "host_with_key", "branch_in_use"],
];
const SAID: Record<string, string> = {
  invalid_request: "The control plane can’t accept that.",
  repo_exists: "This repo is here already. Open its settings from the list of repos.",
  stale_repo:
    "These settings were changed in the meantime, such as in another window, so nothing was saved yet. Your words are still here. Look at what changed, then save again.",
};

async function answerOf(response: Response): Promise<Response> {
  if (response.ok) return response;
  const { error } = (await response.json()) as { error: { code: string; message: string } };
  const message = TOLD.includes(error.code)
    ? error.message.replace(/(?<![.!?])$/, ".")
    : SAID[error.code];
  throw message === undefined ? new Error(error.message) : new RefusedError(error.code, message);
}

export const read = async <T>(api: ApiAddresses, path: string): Promise<T> => {
  const response = await fetch(`${api.url}${path}`, {
    cache: "no-store",
    signal: AbortSignal.timeout(READ_MS),
  });
  return (await (await answerOf(response)).json()) as T;
};

/** `key` is the idempotency key, so the same thing can be sent again and takes effect once. */
export const send = async (
  api: ApiAddresses,
  path: string,
  key: string,
  body: object,
): Promise<Response> => {
  const isFile = body instanceof Blob;
  const response = await fetch(`${api.url}${path}`, {
    method: "POST",
    headers: {
      // The control plane goes by what is in a file.
      "content-type": isFile ? "application/octet-stream" : "application/json",
      "idempotency-key": key,
    },
    body: isFile ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(SEND_MS),
  });
  return answerOf(response);
};

const NOT_SENT = "That didn’t go through. Please try again.";
export const whyNotSent = (error: unknown): string =>
  error instanceof RefusedError ? error.message : NOT_SENT;
