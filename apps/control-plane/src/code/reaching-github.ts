import { IntegratorError } from "@artisan/core";

/** What git says when it could not reach GitHub, or GitHub was not able to answer. */
const UNREACHABLE =
  /could not resolve|(failed|couldn't|unable) to connect|connection (was|reset|refused|timed out)|operation timed out|returned error: (5\d\d|429)|hung up|early eof|empty reply|unexpected disconnect|took longer than/i;

/**
 * Runs a git command that contacts GitHub. After any failure the token is no longer used, because
 * git does not say reliably that it was the token, and a new one costs only a request.
 */
export async function reachingGitHub<T>(work: () => Promise<T>, forget: () => void): Promise<T> {
  try {
    return await work();
  } catch (error) {
    forget();
    if (error instanceof Error && UNREACHABLE.test(error.message)) {
      throw new IntegratorError("unavailable", error.message, { cause: error });
    }
    throw error;
  }
}
