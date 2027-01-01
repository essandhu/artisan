import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";

import type { CodeTransfer, SandboxProvider, SandboxRef, SavedCode } from "@artisan/core";
import { hasUnfinishedRun, readRepo, type Queryable, type RepoView } from "@artisan/db";

import { plainText } from "../problem.ts";
import { linksIn, readChanges, readTree, type ChangeLimits } from "./changes.ts";
import { authorizationOf, nameOf } from "./github-app.ts";
import { reachingGitHub } from "./reaching-github.ts";
import {
  hash,
  RepoCopies,
  type DownloadLimits,
  type Remote,
  type RepoCopy,
} from "./repo-copies.ts";

export interface GitCodeOptions {
  sandboxes: SandboxProvider;
  database: Queryable;
  /** Where copies of repos are kept. It must outlive a restart, and belong to one harness only. */
  folder: string;
  /** Returns a token that can read this repo and do nothing else. A public repo needs none. */
  token?: (repo: RepoView) => Promise<string>;
  /** Called when a download fails, so that the next one does not get the same token. */
  forgetToken?: (repo: RepoView) => void;
  /** Returns how many bytes GitHub says a repo takes up, to refuse one before it is downloaded. */
  size?: (repo: RepoView) => Promise<number>;
  /** Where to download a repo. Tests change this. */
  url?: (repo: RepoView) => string;
  limits?: Partial<CodeLimits>;
}

export interface CodeLimits {
  download: DownloadLimits;
  changes: ChangeLimits;
  /** How long each step in a sandbox may take. */
  sandboxSeconds: number;
}

const DEFAULT_LIMITS: CodeLimits = {
  download: { bytes: 200_000_000, copyBytes: 2_000_000_000, ms: 10 * 60_000 },
  changes: { files: 5000, bytes: 50_000_000 },
  sandboxSeconds: 300,
};
/** The names of the changed files come before their content. */
const MAX_HEADER_BYTES = 5_000_000;
const TIDY_MS = 10 * 60_000;
/** The workflows and actions that GitHub Actions runs, which the harness may not push. */
export const ACTIONS_FILES = [
  ".github/workflows",
  ".github/actions",
  // A repo can keep an action of its own in any folder.
  ...[":(glob)**/action.yml", ":(glob)**/action.yaml"],
];
const AUTHOR = "Artisan <artisan@artisan.invalid>";

let script: string | undefined;
const readScript = () =>
  (script ??= stripTypeScriptTypes(
    readFileSync(new URL("./in-sandbox.ts", import.meta.url), "utf8"),
  ));

export const gitHubUrl = (repo: RepoView) => `https://github.com/${nameOf(repo)}.git`;

/**
 * Takes code from GitHub to a sandbox, and an agent's work back to the harness. A sandbox never
 * contacts GitHub. What comes out of one is only names and content of files, which the harness
 * makes into a commit of its own. It never runs git on a folder that an agent could write to.
 */
export class GitCode implements CodeTransfer {
  readonly #options: GitCodeOptions;
  readonly #limits: CodeLimits;
  readonly #copies: RepoCopies;
  /** Work under way, by idempotency key, so that a retry joins it. */
  readonly #running = new Map<string, Promise<unknown>>();
  readonly #tidying: NodeJS.Timeout;

  constructor(options: GitCodeOptions) {
    this.#options = options;
    this.#limits = { ...DEFAULT_LIMITS, ...options.limits };
    const { folder, database } = options;
    this.#copies = new RepoCopies(folder, (repoId) => hasUnfinishedRun(database, repoId));
    this.#tidying = setInterval(() => void this.tidy(), TIDY_MS);
    this.#tidying.unref();
  }

  /** Deletes each copy of a repo that no run needs any more. Also happens by itself now and then. */
  tidy(): Promise<void> {
    return this.#copies.tidy();
  }

  /** Lends the integrator the copy that holds a run's work, and keeps it meanwhile. */
  useCopy<T>(repoId: string, work: (copy: RepoCopy) => Promise<T>): Promise<T> {
    return this.#copies.use(repoId, work);
  }

  close(): void {
    clearInterval(this.#tidying);
  }

  load(
    sandbox: SandboxRef,
    { idempotencyKey, repoId, commit }: { idempotencyKey: string; repoId: string; commit?: string },
  ): Promise<void> {
    return this.#once(idempotencyKey, () =>
      this.#copies.use(repoId, async (copy) => {
        const repo = await readRepo(this.#options.database, repoId);
        // Kept until the work is saved, which is compared with it. A retry after a restart must not
        // choose a newer commit than the first try did.
        const name = loadedInto(sandbox);
        const loaded =
          (await copy.find(name)) ??
          (await copy.nameOnce(name, await this.#findCommit(copy, repo, commit)));
        if (commit !== undefined && loaded !== commit) {
          throw new Error("This sandbox already has other code");
        }
        const isLoaded = `refs/artisan/ready/${idOf(sandbox)}`;
        if (await copy.find(isLoaded)) return;

        const bundle = `/tmp/artisan-${randomUUID()}`;
        const content = await copy.pack(name, this.#limits.download.copyBytes);
        await this.#options.sandboxes.writeFiles(sandbox, [{ path: bundle, content }]);
        // Only the first try with this key runs, with the bundle that it sent.
        const args = ["load", bundle, name, repo.defaultBranch];
        await this.#run(sandbox, `${idempotencyKey}/run`, args, 0);
        await copy.nameOnce(isLoaded, loaded);
      }),
    );
  }

  save(
    sandbox: SandboxRef,
    { idempotencyKey, repoId, branch }: { idempotencyKey: string; repoId: string; branch: string },
  ): Promise<SavedCode | null> {
    return this.#once(idempotencyKey, () =>
      this.#copies.use(repoId, async (copy) => {
        const base = await copy.find(loadedInto(sandbox));
        if (base === undefined) throw new Error("No code was loaded into this sandbox");
        const name = `refs/artisan/saved/${hash(idempotencyKey)}`;
        const saved =
          (await copy.find(name)) ??
          (await copy.nameOnce(name, await this.#takeOut(copy, base, sandbox, branch)));
        if (saved === base) return null;
        return { commit: saved, files: await copy.changedFiles(base, saved) };
      }),
    );
  }

  /** Returns a commit with the sandbox's files, or `base` if they are the same. */
  async #takeOut(
    copy: RepoCopy,
    base: string,
    sandbox: SandboxRef,
    branch: string,
  ): Promise<string> {
    const { changes: limits } = this.#limits;
    const listing = await copy.run(["ls-tree", "-r", "-z", base]);
    const path = `/tmp/artisan-${randomUUID()}`;
    await this.#options.sandboxes.writeFiles(sandbox, [{ path, content: listing }]);
    // It changes nothing that matters, so each try may run it again.
    const args = ["save", path, String(limits.bytes)];
    const maxBytes = limits.bytes + MAX_HEADER_BYTES;
    const printed = await this.#run(sandbox, randomUUID(), args, maxBytes);
    const files = readTree(listing);
    const links = linksIn(files);
    const targets = await copy.read(links.map(({ hash }) => hash));
    const leadsTo = links.map(({ path }, i): [string, string] => [
      path,
      targets[i]?.toString("latin1") ?? "",
    ]);
    const changes = readChanges(printed, { files, links: new Map(leadsTo) }, limits);
    if (changes.length === 0) return base;
    const message = `Changes for ${branch}`;
    const about = { message, author: AUTHOR };
    const made = await copy.commit(base, changes, about);
    const tree = await copy.treeOf(made);
    if (tree === (await copy.treeOf(base))) return base;
    const parent = await this.#beforeUndone(copy, made, base);
    const commit = parent === base ? made : await copy.commitTree(parent, tree, about);
    await copy.nameOnce(madeHere(commit), commit);
    return commit;
  }

  /**
   * Returns the commit that new work has to follow. It is `base`, unless the work undoes what earlier
   * work of the run did to GitHub Actions files. Then it is the commit from before that, because
   * GitHub may refuse a branch with such a change anywhere in its history.
   */
  async #beforeUndone(copy: RepoCopy, made: string, base: string): Promise<string> {
    let commit = base;
    while (await copy.isChanged(commit, made, ACTIONS_FILES)) {
      // What came before the harness's own commits is the repo's, so the change is not an undo.
      if ((await copy.find(madeHere(commit))) === undefined) return base;
      commit = await copy.parentOf(commit);
    }
    return commit;
  }

  async #findCommit(copy: RepoCopy, repo: RepoView, commit?: string): Promise<string> {
    if (commit !== undefined && (await copy.has(commit))) return commit;
    await this.#checkSize(copy, repo);
    const remote = await this.#remoteOf(repo);
    const newest = await reachingGitHub(
      () => copy.download(remote, this.#limits.download),
      () => this.#options.forgetToken?.(repo),
    );
    if (commit === undefined) return newest;
    if (await copy.has(commit)) return commit;
    throw new Error("The harness no longer has the code that this run needs");
  }

  /** Only for a first download, because later ones bring just what is new. */
  async #checkSize(copy: RepoCopy, repo: RepoView): Promise<void> {
    const { size } = this.#options;
    const { bytes: most } = this.#limits.download;
    if (!size || (await copy.run(["for-each-ref", "--count=1"])).length > 0) return;
    const bytes = await size(repo);
    if (bytes <= most) return;
    const inMegabytes = (count: number) => String(Math.ceil(count / 1_000_000));
    throw new Error(
      `GitHub says the repo takes up ${inMegabytes(bytes)} MB, and at most ${inMegabytes(most)} MB can be downloaded`,
    );
  }

  async #remoteOf(repo: RepoView): Promise<Remote> {
    const { url = gitHubUrl, token } = this.#options;
    const remote = { url: url(repo), branch: repo.defaultBranch };
    if (!token) return remote;
    return { ...remote, authorization: authorizationOf(await token(repo)) };
  }

  /** Runs `in-sandbox.ts` to its end, and returns what it printed. */
  async #run(sandbox: SandboxRef, key: string, args: string[], maxBytes: number): Promise<Buffer> {
    const { sandboxes } = this.#options;
    const command = await sandboxes.exec(sandbox, {
      idempotencyKey: key,
      argv: ["node", "--input-type=module", "-e", readScript(), ...args],
      maxSeconds: this.#limits.sandboxSeconds,
    });
    const printed: Uint8Array[] = [];
    let size = 0;
    let errors = "";
    for await (const chunk of sandboxes.output(command, 0)) {
      if (chunk.kind === "exit") {
        if (chunk.code === 0) return Buffer.concat(printed);
        const why = chunk.reason === "timed_out" ? "It took too long" : errors.trim();
        throw new Error(`Could not ${args[0] ?? "run"} the code: ${plainText(why, 1000)}`);
      }
      if (chunk.stream === "stderr") {
        if (errors.length < 10_000) errors += Buffer.from(chunk.data).toString("utf8");
        continue;
      }
      size += chunk.data.length;
      if (size > maxBytes) {
        await sandboxes.kill(command);
        throw new Error("The sandbox sent more than can be saved");
      }
      printed.push(chunk.data);
    }
    throw new Error("The sandbox stopped answering");
  }

  async #once<T>(key: string, work: () => Promise<T>): Promise<T> {
    const running = this.#running.get(key) as Promise<T> | undefined;
    if (running) return running;
    const started = work();
    this.#running.set(key, started);
    try {
      return await started;
    } finally {
      this.#running.delete(key);
    }
  }
}

const idOf = ({ provider, id }: SandboxRef) => hash(`${provider}\0${id}`);
/** Marks a commit as one of the harness's own. */
const madeHere = (commit: string) => `refs/artisan/made/${commit}`;
const loadedInto = (sandbox: SandboxRef) => `refs/artisan/loaded/${idOf(sandbox)}`;
