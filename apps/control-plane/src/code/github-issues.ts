import {
  InputError,
  IntegratorError,
  type BriefMaterial,
  type InputSource,
  type RunInput,
} from "@artisan/core";
import type { RepoView } from "@artisan/db";
import { z } from "zod";

import { accepted, GitHubRefusal, type GitHubAnswer, type GitHubApp } from "./github-app.ts";

/** As many as GitHub gives at once. */
const MAX_COMMENTS = 100;

const userSchema = z.object({ login: z.string().regex(/^[\w[\]-]{1,100}$/) }).nullish();
const issueSchema = z.object({
  title: z.string(),
  body: z.string().nullish(),
  user: userSchema,
  comments: z.int().nonnegative(),
  /** GitHub counts a pull request as an issue too. */
  pull_request: z.unknown().optional(),
});
const commentsSchema = z.array(
  z.object({ id: z.int().positive(), body: z.string().nullish(), user: userSchema }),
);

/**
 * Reads a GitHub issue: its title, its text and its comments, without the pictures in them. Each
 * comment is a source of its own, so that text in one cannot pass for another. All of it is from
 * outside, also what the person who starts the run wrote, because others can edit it.
 */
export class GitHubIssues implements InputSource<"github-issue"> {
  readonly kind = "github-issue";
  readonly #app: GitHubApp;

  constructor(app: GitHubApp) {
    this.#app = app;
  }

  async load({
    repo: fullName,
    number,
  }: Extract<RunInput, { kind: "github-issue" }>): Promise<BriefMaterial[]> {
    const [owner = "", name = ""] = fullName.split("/");
    const repo = { id: "", owner, name, defaultBranch: "" };
    const path = `/issues/${String(number)}`;
    const which = `Issue #${String(number)}`;
    try {
      const issue = issueSchema.parse(await this.#read(repo, path));
      if (issue.pull_request != null)
        throw new InputError("unusable", `${which} is a pull request.`);
      if (issue.comments > MAX_COMMENTS) {
        throw new InputError(
          "unusable",
          `${which} has ${String(issue.comments)} comments, and Artisan reads at most ${String(MAX_COMMENTS)}.`,
        );
      }
      const comments =
        issue.comments === 0
          ? []
          : commentsSchema.parse(
              await this.#read(repo, `${path}/comments?per_page=${String(MAX_COMMENTS)}`),
            );
      const url = `https://github.com/${fullName}${path}`;
      const from = (label: string, url: string, text: string): BriefMaterial => ({
        source: { kind: "github-issue", label, url },
        trust: "outside",
        content: { type: "text", text },
      });
      return [
        from(`${which}${by(issue.user)}`, url, [issue.title, issue.body ?? ""].join("\n\n").trim()),
        ...comments
          .filter(({ body }) => body?.trim())
          .map(({ id, body, user }) =>
            from(
              `Comment on issue #${String(number)}${by(user)}`,
              `${url}#issuecomment-${String(id)}`,
              body ?? "",
            ),
          ),
      ];
    } catch (error) {
      if (error instanceof IntegratorError) {
        throw new InputError("unavailable", `${which} could not be read. ${error.message}`, {
          cause: error,
        });
      }
      const what =
        error instanceof InputError || error instanceof GitHubRefusal ? error.message : undefined;
      if (what === undefined) throw error;
      throw new InputError(
        "unusable",
        `${which} cannot be used. ${what} Put that right and resume, or stop this run and start another.`,
        { cause: error },
      );
    }
  }

  /**
   * An app that may not read issues can still read those of a public repo. So it then asks again
   * with the right that it always has.
   */
  async #read(repo: RepoView, path: string): Promise<unknown> {
    let answer: GitHubAnswer;
    let isAllowed = true;
    try {
      answer = await this.#app.request(repo, "issues", "GET", path);
    } catch (error) {
      if (!(error instanceof GitHubRefusal)) throw error;
      isAllowed = false;
      answer = await this.#app.request(repo, "read", "GET", path);
    }
    if (!isAllowed && (answer.status === 403 || answer.status === 404)) {
      throw new GitHubRefusal(
        "The GitHub App may not read the issues of this repo. Give it read access to issues in its settings on GitHub, and accept that where it is installed.",
      );
    }
    if (answer.status >= 300 && answer.status < 400) {
      throw new GitHubRefusal("It was moved to another repo, or its repo has a new name.");
    }
    if (answer.status === 404 || answer.status === 410) {
      throw new GitHubRefusal("There is no such issue on GitHub.");
    }
    return accepted(answer);
  }
}

const by = (user: z.infer<typeof userSchema>) => (user ? ` by ${user.login}` : "");
