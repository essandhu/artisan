import { setTimeout as delay } from "node:timers/promises";

import { IntegratorError, type Integrator, type PullRequest, type PushedWork } from "@artisan/core";
import { readRepo, type Queryable, type RepoView } from "@artisan/db";
import { z } from "zod";

import { ACTIONS_FILES, gitHubUrl, type GitCode } from "./git-code.ts";
import { accepted, authorizationOf, GitHubRefusal, type GitHubApp } from "./github-app.ts";
import { reachingGitHub } from "./reaching-github.ts";
import type { RepoCopy } from "./repo-copies.ts";

export interface GitHubIntegratorOptions {
  app: Pick<GitHubApp, "token" | "forgetToken" | "request">;
  /** Holds the work that is pushed. */
  code: GitCode;
  database: Queryable;
  /** Where to push to. Tests change this. */
  url?: (repo: RepoView) => string;
  /** How long to wait before looking again at a branch that GitHub's API may not show yet. */
  lookAgainMs?: number;
}

/** A person who stops the run may have to wait this long. */
const PUSH_MS = 3 * 60_000;
/** What GitHub says when it will not take a push, however often it is tried. */
const REFUSED = /refusing to allow|protected branch|rule violations|hook declined|\bGH\d{3}\b/i;

/** How often to look for a pushed branch before someone else must have changed it. */
const LOOKS = 6;

const refSchema = z.object({ object: z.object({ sha: z.string() }) });
const pullRequestSchema = z.object({
  number: z.int().positive(),
  html_url: z.url({ protocol: /^https$/ }),
  state: z.string(),
  merged_at: z.string().nullable(),
  head: z.object({
    ref: z.string(),
    sha: z.string(),
    repo: z.object({ full_name: z.string() }).nullable(),
  }),
  base: z.object({ ref: z.string() }),
});

/** The only part of the harness that can push. It only ever adds to a run's own branch. */
export class GitHubIntegrator implements Integrator {
  readonly #options: GitHubIntegratorOptions;
  /** Work under way, by idempotency key, so that a retry joins it. */
  readonly #running = new Map<string, Promise<unknown>>();

  constructor(options: GitHubIntegratorOptions) {
    this.#options = options;
  }

  push(work: PushedWork): Promise<void> {
    return this.#once(`push ${work.idempotencyKey}`, async () => {
      const repo = await this.#repoFor(work);
      await this.#options.code.useCopy(work.repoId, (copy) => this.#push(copy, repo, work));
    });
  }

  openPullRequest(work: PushedWork & { title: string; body: string }): Promise<PullRequest> {
    return this.#once(`open ${work.idempotencyKey}`, async () => {
      const repo = await this.#repoFor(work);
      const { branch, title, body } = work;
      const own = await this.#findOwn(repo, work);
      if (own) return own;
      await this.#waitForBranch(repo, work);
      const open = await this.#findOpen(repo, work);
      if (open) return open;
      const answer = await this.#options.app.request(repo, "write", "POST", "/pulls", {
        ...{ title, body, head: branch, base: repo.defaultBranch, draft: false },
      });
      // An earlier try may have opened it only just now.
      const opened = answer.status === 422 ? await this.#findOpen(repo, work) : undefined;
      return opened ?? toPullRequest(pullRequestSchema.parse(accepted(answer)));
    });
  }

  /** GitHub's API can be a little behind what git has just pushed. */
  async #waitForBranch(repo: RepoView, { branch, commit }: PushedWork): Promise<void> {
    const { app, lookAgainMs = 2000 } = this.#options;
    for (let looks = 1; ; looks++) {
      const ref = await app.request(repo, "write", "GET", `/git/ref/heads/${branch}`);
      if (ref.status !== 404 && refSchema.parse(accepted(ref)).object.sha === commit) return;
      if (looks >= LOOKS) throw changedByOthers(branch);
      await delay(lookAgainMs);
    }
  }

  /** All pull requests from the run's branch, the newest first. */
  async #list(repo: RepoView, { branch }: PushedWork) {
    const query = new URLSearchParams({
      ...{ head: `${repo.owner}:${branch}`, base: repo.defaultBranch },
      ...{ state: "all", per_page: "100" },
    });
    const answer = await this.#options.app.request(repo, "write", "GET", `/pulls?${String(query)}`);
    const fullName = `${repo.owner}/${repo.name}`.toLowerCase();
    // Checked again, because GitHub ignores a filter that it cannot read.
    return z
      .array(pullRequestSchema)
      .parse(accepted(answer))
      .filter(
        ({ head, base }) =>
          head.ref === branch &&
          head.repo?.full_name.toLowerCase() === fullName &&
          base.ref === repo.defaultBranch,
      );
  }

  /**
   * Returns the pull request that an earlier try opened for exactly this work. A person may have
   * merged it since, and deleted its branch.
   */
  async #findOwn(repo: RepoView, work: PushedWork): Promise<PullRequest | undefined> {
    const own = (await this.#list(repo, work)).filter(({ head }) => head.sha === work.commit);
    const good = own.find(({ state, merged_at }) => state === "open" || merged_at !== null);
    if (good) return toPullRequest(good);
    const [closed] = own;
    if (!closed) return undefined;
    throw new IntegratorError(
      "refused",
      `Pull request #${String(closed.number)} for this work was closed. If that was a mistake, reopen it on GitHub, then resume. Otherwise stop the run.`,
    );
  }

  /** Also returns one that is open for the run's earlier work, which now shows this work too. */
  async #findOpen(repo: RepoView, work: PushedWork): Promise<PullRequest | undefined> {
    const open = (await this.#list(repo, work)).find(({ state }) => state === "open");
    return open && toPullRequest(open);
  }

  async #push(copy: RepoCopy, repo: RepoView, work: PushedWork): Promise<void> {
    const { branch, commit, firstCommit } = work;
    if (!(await copy.has(commit)) || !(await copy.has(firstCommit))) {
      throw new Error("The harness no longer has the work of this run");
    }
    const base = await copy.parentOf(firstCommit);
    if (!(await isWithin(copy, base, commit))) {
      throw new Error("The work does not build on the code that the run began with");
    }
    if ((await copy.treeOf(base)) === (await copy.treeOf(commit))) {
      throw new IntegratorError(
        "no_changes",
        "Nothing is left of what the run changed, so there is no pull request to open. Send the agent a message, then resume.",
      );
    }
    // In each commit, because GitHub may look at all of them.
    const listed = await copy.run([
      ...["log", "--format=", "-z", "--name-only", "--no-renames", "--full-history"],
      ...[`${base}..${commit}`, "--", ...ACTIONS_FILES],
    ]);
    const files = [...new Set(listed.toString().split("\0").filter(Boolean))];
    if (files.length > 0) {
      throw new IntegratorError(
        "refused",
        `This work changes files that GitHub Actions runs, which Artisan may not push: ${files.slice(0, 10).join(", ")}. Tell the agent to undo that and to describe the change instead, then resume.`,
      );
    }

    const { app, url = gitHubUrl } = this.#options;
    const address = url(repo);
    const options = {
      protocol: new URL(address).protocol.slice(0, -1),
      authorization: authorizationOf(await app.token(repo, "write")),
    };
    const reaching = (args: string[], maxMs?: number) =>
      reachingGitHub(
        () => copy.run(args, { ...options, ...(maxMs !== undefined && { maxMs }) }),
        () => {
          app.forgetToken(repo, "write");
        },
      );
    const ref = `refs/heads/${branch}`;
    const readTip = async () => {
      const printed = (await reaching(["ls-remote", address, ref])).toString();
      const found = printed.split("\n").map((line) => line.split("\t"));
      return found.find(([, name]) => name === ref)?.[0];
    };
    /** Whether the work is there already. Throws if anything is that did not come from the run. */
    const isThere = async () => {
      const tip = await readTip();
      if (tip === undefined || tip === commit) return tip === commit;
      if (!(await copy.has(tip)) || !(await isWithin(copy, tip, commit))) {
        throw changedByOthers(branch);
      }
      return false;
    };

    if (await isThere()) return;
    // A branch that was deleted after a merge must not come back.
    if ((await readTip()) === undefined && (await this.#findOwn(repo, work))) return;
    try {
      // Without force, so GitHub refuses it if the branch has changed since it was looked at.
      const args = ["push", "--quiet", "--no-follow-tags", address, `${commit}:${ref}`];
      await reaching(args, PUSH_MS);
    } catch (error) {
      if (await isThere()) return;
      const message = error instanceof Error ? error.message : String(error);
      if (REFUSED.test(message)) {
        throw new IntegratorError("refused", `GitHub does not accept this work. ${message}`);
      }
      throw error;
    }
  }

  /** Refuses any branch but a run's own, before GitHub is contacted. */
  async #repoFor({ repoId, branch }: PushedWork): Promise<RepoView> {
    const repo = await readRepo(this.#options.database, repoId);
    const isOwn =
      /^artisan\/[\w-][\w.-]*$/.test(branch) &&
      !branch.includes("..") &&
      !/\.(lock)?$/.test(branch) &&
      branch.toLowerCase() !== repo.defaultBranch.toLowerCase();
    if (!isOwn) {
      throw new IntegratorError(
        "refused",
        `Artisan only pushes to a run's own branch, and ${branch} is not one.`,
      );
    }
    return repo;
  }

  async #once<T>(key: string, work: () => Promise<T>): Promise<T> {
    const running = this.#running.get(key) as Promise<T> | undefined;
    if (running) return running;
    const started = work().catch((error: unknown) => {
      if (!(error instanceof GitHubRefusal)) throw error;
      const message = `${error.message} Put that right, then resume.`;
      throw new IntegratorError("refused", message, { cause: error });
    });
    this.#running.set(key, started);
    try {
      return await started;
    } finally {
      this.#running.delete(key);
    }
  }
}

const toPullRequest = ({ number, html_url: url }: z.infer<typeof pullRequestSchema>) => ({
  number,
  url,
});

/** Whether one commit is part of another's history. */
async function isWithin(copy: RepoCopy, commit: string, other: string): Promise<boolean> {
  return (await copy.run(["rev-list", "--max-count=1", commit, `^${other}`])).length === 0;
}

const changedByOthers = (branch: string) =>
  new IntegratorError(
    "refused",
    `The branch ${branch} on GitHub was changed or deleted by someone else, so nothing was pushed over it. To go on, delete the branch there if you do not need what is in it, then resume.`,
  );
