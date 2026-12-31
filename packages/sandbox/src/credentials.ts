import { execFile } from "node:child_process";
import { promisify } from "node:util";

/** A key for a model that the proxy adds to requests, and all that it may be used for. */
export interface Credential {
  /** A function if it does not last. It is then asked for again before every request. */
  value: string | (() => Promise<string>);
  /** The only host that ever receives it. */
  host: string;
  header: string;
  /** What comes before it in the header. */
  scheme?: string;
  /** The only requests it is added to, such as `POST /v1/messages`. */
  requests: string[];
  /** Which variables tell a program in the sandbox the address to use, and what to use as a key. */
  variables: { url: string; key: string };
}

const ANTHROPIC = {
  host: "api.anthropic.com",
  requests: ["POST /v1/messages", "POST /v1/messages/count_tokens"],
  variables: { url: "ANTHROPIC_BASE_URL", key: "ANTHROPIC_API_KEY" },
};

export const anthropicKey = (value: string): Credential => ({
  ...ANTHROPIC,
  ...{ value, header: "x-api-key" },
});

/** The `ant` profile that is used unless another is named. */
export const DEFAULT_PROFILE = "artisan";

/**
 * Uses a sign-in with the `ant` CLI. Its token does not last, and `ant` renews it when needed. That
 * takes a fraction of the time that a model does, so nothing here has to know how long it lasts.
 */
export const anthropicSignIn = (
  profile = DEFAULT_PROFILE,
  command: [file: string, ...args: string[]] = ["ant"],
): Credential => {
  let asking: Promise<string> | undefined;
  return {
    ...ANTHROPIC,
    ...{ header: "authorization", scheme: "Bearer" },
    // Requests at the same time share one answer.
    value: () =>
      (asking ??= askAnt(profile, command).finally(() => {
        asking = undefined;
      })),
  };
};

async function askAnt(profile: string, [file, ...args]: [string, ...string[]]): Promise<string> {
  const env: NodeJS.ProcessEnv = { ...process.env, ANTHROPIC_PROFILE: profile };
  // The CLI would use these instead of the profile.
  delete env["ANTHROPIC_API_KEY"];
  delete env["ANTHROPIC_AUTH_TOKEN"];
  let printed: string;
  try {
    const { stdout } = await promisify(execFile)(
      file,
      [...args, "auth", "print-credentials", "--access-token"],
      // In the variable and not as an option, because the harness has its own name for it.
      { env, timeout: 30_000, windowsHide: true },
    );
    printed = stdout.trim();
  } catch (error) {
    const { code } = error as { code?: unknown };
    const why = code === "ENOENT" ? "The ant CLI is not installed" : "The ant CLI gave no token";
    // Without the cause, because it holds what the command printed, which could be a token.
    // eslint-disable-next-line preserve-caught-error
    throw new Error(`${why}. Sign in with: ant auth login --profile ${profile}`);
  }
  if (!/^[!-~]{16,1000}$/.test(printed)) {
    throw new Error("The ant CLI printed something that is not a token");
  }
  return printed;
}

/** An API key if there is one, and else a sign-in with the `ant` CLI. */
export const anthropicFrom = (env: Record<string, string | undefined>): Credential =>
  env["ANTHROPIC_API_KEY"]
    ? anthropicKey(env["ANTHROPIC_API_KEY"])
    : anthropicSignIn(env["ARTISAN_CLAUDE_PROFILE"] || DEFAULT_PROFILE);
