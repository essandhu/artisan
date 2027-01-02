import { createPrivateKey, sign, type KeyObject } from "node:crypto";

import { holdSecrets, IntegratorError } from "@artisan/core";
import type { RepoView } from "@artisan/db";
import { z } from "zod";

import { plainText } from "../problem.ts";

/** What a token may do. A download never needs more than to read. */
const PERMISSIONS = {
  read: { contents: "read", metadata: "read" },
  issues: { issues: "read", metadata: "read" },
  write: { contents: "write", metadata: "read", pull_requests: "write" },
} as const;
export type Access = keyof typeof PERMISSIONS;

export interface GitHubAppOptions {
  /** The app's client ID, or its app ID. Neither is a secret. */
  id: string;
  /** The text of the `.pem` file that GitHub gave for the app. It stays in the harness. */
  privateKey: string;
  /** Tests change this. */
  apiUrl?: string;
}

/** GitHub allows ten minutes. */
const JWT_SECONDS = 9 * 60;
/** Two clocks may differ by this much. */
const CLOCK_SECONDS = 60;
/** A token is replaced this long before it ends, because a download can take ten minutes. */
const SPARE_MS = 15 * 60_000;
const ANSWER_MS = 30_000;

/** GitHub or its settings say no. Asking again does not help until a person changes something. */
export class GitHubRefusal extends Error {
  override readonly name = "GitHubRefusal";
}

const tokenSchema = z.object({ token: z.string(), expires_at: z.iso.datetime({ offset: true }) });
const problemSchema = z.object({
  message: z.string(),
  errors: z.array(z.object({ message: z.string().optional() })).optional(),
});

export interface GitHubAnswer {
  status: number;
  body: unknown;
}

/** The part of a repo's address that names it, if both names are ones that GitHub allows. */
export function nameOf({ owner, name }: RepoView): string {
  if (![owner, name].every((part) => /^[\w.-]+$/.test(part) && !/^\.+$/.test(part))) {
    throw new Error("The repo's name is not one that GitHub allows");
  }
  return `${owner}/${name}`;
}

/** How git sends a token of GitHub's over HTTP. Whoever logs either form gets it removed. */
export function authorizationOf(token: string): string {
  const encoded = Buffer.from(`x-access-token:${token}`).toString("base64");
  holdSecrets([token, encoded]);
  return `Basic ${encoded}`;
}

/**
 * Talks to GitHub as an app that is installed on chosen repos. Each token works for one repo, for
 * an hour, and with only the rights that its use needs.
 */
export class GitHubApp {
  readonly #id: string;
  readonly #key: KeyObject;
  readonly #apiUrl: string;
  readonly #tokens = new Map<string, Promise<z.infer<typeof tokenSchema>>>();

  constructor({ id, privateKey, apiUrl = "https://api.github.com" }: GitHubAppOptions) {
    this.#id = id;
    this.#apiUrl = apiUrl;
    try {
      this.#key = createPrivateKey(privateKey);
    } catch {
      // The reason could quote the key.
      throw new Error("The GitHub App's private key is not a valid .pem file");
    }
    // A secret cannot have line breaks or be this long, so each line of the key counts as one. Some
    // tools write it all on one line.
    const lines = privateKey.match(/[\w+/=]{32,64}/g) ?? [];
    holdSecrets(lines);
  }

  async token(repo: RepoView, access: Access): Promise<string> {
    const key = `${access} ${nameOf(repo)}`;
    const known = await this.#tokens.get(key)?.catch(() => undefined);
    if (known && Date.parse(known.expires_at) - Date.now() > SPARE_MS) return known.token;
    const created = this.#createToken(repo, access);
    this.#tokens.set(key, created);
    return (await created).token;
  }

  /** Makes the next use get a new token. One ends early when the app is taken off the repo. */
  forgetToken(repo: RepoView, access: Access): void {
    this.#tokens.delete(`${access} ${nameOf(repo)}`);
  }

  /** About how many bytes the repo takes up at GitHub, with all of its branches. */
  async sizeOf(repo: RepoView): Promise<number> {
    const { size } = z
      .object({ size: z.number() })
      .parse(accepted(await this.request(repo, "read", "GET", "")));
    return size * 1024;
  }

  /** Asks for something in one repo. `path` comes after the repo's own address. */
  async request(
    repo: RepoView,
    access: Access,
    method: "GET" | "POST",
    path: string,
    body?: object,
  ): Promise<GitHubAnswer> {
    const token = await this.token(repo, access);
    const answer = await this.#send(token, method, `/repos/${nameOf(repo)}${path}`, body);
    if (answer.status === 401) this.forgetToken(repo, access);
    return answer;
  }

  async #createToken(repo: RepoView, access: Access) {
    const jwt = this.#jwt();
    const found = await this.#send(jwt, "GET", `/repos/${nameOf(repo)}/installation`);
    if (found.status === 404) {
      throw new GitHubRefusal(
        `The GitHub App is not installed on ${nameOf(repo)}. Install it there first.`,
      );
    }
    const { id } = z.object({ id: z.number() }).parse(accepted(found));
    const path = `/app/installations/${String(id)}/access_tokens`;
    const answer = await this.#send(jwt, "POST", path, {
      repositories: [repo.name],
      permissions: PERMISSIONS[access],
    });
    const created = tokenSchema.parse(accepted(answer));
    holdSecrets([created.token]);
    return created;
  }

  #jwt(): string {
    const now = Math.floor(Date.now() / 1000);
    const claims = { iat: now - CLOCK_SECONDS, exp: now + JWT_SECONDS, iss: this.#id };
    const text = [{ alg: "RS256", typ: "JWT" }, claims]
      .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
      .join(".");
    return `${text}.${sign("sha256", Buffer.from(text), this.#key).toString("base64url")}`;
  }

  async #send(token: string, method: string, path: string, body?: object): Promise<GitHubAnswer> {
    let response: Response;
    let text: string;
    try {
      response = await fetch(`${this.#apiUrl}${path}`, {
        method,
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${token}`,
          "user-agent": "artisan",
          "x-github-api-version": "2026-03-10",
        },
        ...(body && { body: JSON.stringify(body) }),
        // Git does not follow a redirect either, so a repo that moved needs its new name.
        redirect: "manual",
        signal: AbortSignal.timeout(ANSWER_MS),
      });
      text = await response.text();
    } catch (error) {
      throw new IntegratorError("unavailable", "GitHub did not answer", { cause: error });
    }
    const { status, headers } = response;
    const isLimited =
      status === 429 ||
      (status === 403 &&
        (headers.get("x-ratelimit-remaining") === "0" || headers.has("retry-after")));
    if (status >= 500 || isLimited) {
      throw new IntegratorError("unavailable", `GitHub answered with ${String(status)}`);
    }
    return { status, body: parsed(text) };
  }
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Returns what GitHub sent, or throws with its reason for refusing. */
export function accepted({ status, body }: GitHubAnswer): unknown {
  if (status >= 200 && status < 300) return body;
  if (status >= 300 && status < 400) {
    throw new GitHubRefusal(
      "The repo has moved on GitHub. Change its name in the repo's settings.",
    );
  }
  const { data } = problemSchema.safeParse(body);
  const reasons = [data?.message, ...(data?.errors ?? []).map(({ message }) => message)];
  const why = plainText(reasons.filter(Boolean).join(". "), 500);
  const message = `GitHub refused with ${String(status)}: ${why}`;
  // A token can end early, and the next try gets a new one.
  throw status === 401 ? new Error(message) : new GitHubRefusal(message);
}
