import {
  InputError,
  IntegratorError,
  removeSecrets,
  SandboxError,
  type PauseReason,
} from "@artisan/core";

/**
 * Something outside the control plane that did not work, as plain data. DBOS stores what a step
 * returns, and an error would lose its class there.
 */
export interface Problem {
  reason: Extract<
    PauseReason,
    | "sandbox_lost"
    | "service_unavailable"
    | "pull_request_blocked"
    | "no_progress"
    | "inputs_unusable"
    | "internal_error"
  >;
  message: string;
}

export type Result<T> = { ok: true; value: T } | { ok: false; problem: Problem };

/** Whether a person has to do something first, so that another try does not help. */
export const needsPerson = (
  reason: Problem["reason"],
): reason is "pull_request_blocked" | "no_progress" | "inputs_unusable" =>
  reason === "pull_request_blocked" || reason === "no_progress" || reason === "inputs_unusable";

/** A service did not answer, and trying again later may work. */
export class UnavailableError extends Error {}

/** A call that took too long. It may still have its effect later. */
class NoAnswerError extends UnavailableError {}

/** Gives up on a call after `ms`, because one that hangs would hold up the run for good. */
export async function withLimit<T>(work: () => Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeUp = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new NoAnswerError(`There was no answer within ${String(ms / 1000)} seconds`));
    }, ms);
  });
  try {
    return await Promise.race([work(), timeUp]);
  } finally {
    clearTimeout(timer);
  }
}

export function toProblem(error: unknown): Problem {
  const message = plainText(error instanceof Error ? error.message : String(error), 1000);
  if (error instanceof SandboxError && error.code === "lost") {
    return { reason: "sandbox_lost", message };
  }
  if (error instanceof IntegratorError && error.code !== "unavailable") {
    const reason = error.code === "no_changes" ? "no_progress" : "pull_request_blocked";
    return { reason, message };
  }
  if (error instanceof InputError && error.code === "unusable") {
    return { reason: "inputs_unusable", message };
  }
  if (
    error instanceof InputError ||
    error instanceof UnavailableError ||
    error instanceof IntegratorError ||
    (error instanceof SandboxError && error.code === "unavailable")
  ) {
    return { reason: "service_unavailable", message };
  }
  return { reason: "internal_error", message };
}

/**
 * Makes any string fit an event: not empty, not too long, and only what Postgres can store. Secrets
 * go before it is cut short, because half of one could not be recognised.
 */
export const plainText = (value: string, maxLength: number): string =>
  removeSecrets(value.replaceAll("\0", "")).slice(0, maxLength).toWellFormed() || "(no details)";
