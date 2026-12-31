import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { Change } from "./changes.ts";
import { git, type GitOptions } from "./git.ts";

export const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 32);

/** Where to download a repo from. */
export interface Remote {
  url: string;
  branch: string;
  authorization?: string;
}

export interface DownloadLimits {
  /** How large a copy may become by downloading. */
  bytes: number;
  ms: number;
}

/**
 * The harness's own copy of one repo. It holds only git's data and no checked-out files, so nothing
 * in it can run. Work that has not reached GitHub yet exists only here.
 */
export class RepoCopy {
  readonly #folder: string;
  readonly #git: string;

  constructor(folder: string) {
    this.#folder = folder;
    this.#git = join(folder, "repo.git");
  }

  async prepare(): Promise<void> {
    // Safe to repeat, also after a server died in the middle.
    await initialise(this.#git);
    for (const name of await readdir(this.#folder)) {
      if (name.startsWith("new-")) await remove(join(this.#folder, name));
    }
  }

  run(args: string[], options?: GitOptions): Promise<Buffer> {
    return git(this.#git, args, options);
  }

  /** Returns the commit that a name stands for, if there is one. */
  async find(name: string): Promise<string | undefined> {
    const found = await this.run(["for-each-ref", "--format=%(objectname)", name]);
    return found.toString().trim() || undefined;
  }

  async has(commit: string): Promise<boolean> {
    const input = Buffer.from(`${commit}\n`);
    const found = await this.run(["cat-file", "--batch-check=%(objecttype)"], { input });
    return found.toString().trim() === "commit";
  }

  /** Names a commit for good, which also keeps it. If the name is taken, that commit is returned. */
  async nameOnce(name: string, commit: string): Promise<string> {
    try {
      await this.run(["update-ref", name, commit, "0".repeat(commit.length)]);
      return commit;
    } catch (error) {
      const taken = await this.find(name);
      if (taken === undefined) throw error;
      return taken;
    }
  }

  /**
   * Fetches a branch, and returns its newest commit. It arrives in a folder of its own first, so
   * that one which is too large, or is cut off, leaves nothing here.
   */
  async download({ url, branch, authorization }: Remote, limits: DownloadLimits): Promise<string> {
    const arriving = join(this.#folder, `new-${randomUUID()}`);
    const { protocol } = new URL(url);
    const newest = "refs/heads/newest";
    const watch = async () => {
      if ((await sizeOf(this.#folder)) > limits.bytes) {
        throw new Error(
          `The repo is larger than ${String(limits.bytes / 1_000_000)} MB, which is the most that can be downloaded`,
        );
      }
    };
    try {
      await initialise(arriving);
      // With what is already here, only the rest has to be sent.
      const known = join(this.#git, "objects").replaceAll("\\", "/");
      await writeFile(join(arriving, "objects", "info", "alternates"), `${known}\n`);
      await git(
        arriving,
        ["fetch", "--quiet", "--no-tags", url, `+refs/heads/${branch}:${newest}`],
        {
          protocol: protocol.slice(0, -1),
          ...(authorization !== undefined && { authorization }),
          maxMs: limits.ms,
          watch,
        },
      );
      await watch();
      const name = `refs/artisan/downloaded/${hash(branch)}`;
      await this.run(["fetch", "--quiet", "--no-tags", arriving, `+${newest}:${name}`], {
        protocol: "file",
      });
      const commit = await this.find(name);
      if (commit === undefined) throw new Error("The download brought no commit");
      return commit;
    } finally {
      await remove(arriving);
    }
  }

  /** Everything needed to have this commit in another repo, as one file. */
  async pack(name: string, maxBytes: number): Promise<Buffer> {
    return this.run(["bundle", "create", "--quiet", "-", name], { maxBytes });
  }

  /** Makes a commit out of changes to another, without any of its files touching the disk. */
  async commit(
    base: string,
    changes: Change[],
    { message, author }: { message: string; author: string },
  ): Promise<string> {
    const name = `refs/artisan/new/${randomUUID()}`;
    const text = Buffer.from(message);
    const parts: (string | Buffer)[] = [
      `commit ${name}\ncommitter ${author} ${String(Math.floor(Date.now() / 1000))} +0000\n`,
      ...[`data ${String(text.length)}\n`, text, `\nfrom ${base}\n`],
    ];
    for (const change of changes) {
      if (change.mode === null) {
        parts.push(`D ${quote(change.path)}\n`);
      } else {
        const { path, mode, content } = change;
        parts.push(`M ${mode} inline ${quote(path)}\ndata ${String(content.length)}\n`);
        parts.push(content, "\n");
      }
    }
    parts.push("done\n");
    const input = Buffer.concat(parts.map((part) => Buffer.from(part)));
    await this.run(["fast-import", "--quiet", "--done", "--date-format=raw"], { input });
    const commit = await this.find(name);
    if (commit === undefined) throw new Error("Git made no commit");
    await this.run(["update-ref", "-d", name, commit]);
    return commit;
  }

  async treeOf(commit: string): Promise<string> {
    return (await this.run(["rev-parse", "--verify", `${commit}^{tree}`])).toString().trim();
  }
}

/** The name of a file as fast-import reads it. `path` has one character for each byte. */
const quote = (path: string) =>
  `"${path.replace(/[^ !#-[\]-~]/g, (char) => `\\${char.charCodeAt(0).toString(8).padStart(3, "0")}`)}"`;

const initialise = (folder: string) =>
  git(folder, ["init", "--quiet", "--bare", "--template=", folder]).then(() =>
    mkdir(join(folder, "objects", "info"), { recursive: true }),
  );

const remove = (folder: string) =>
  rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

async function sizeOf(folder: string): Promise<number> {
  const entries = await readdir(folder, { recursive: true });
  const sizes = await Promise.all(
    // Git may have just renamed or removed it.
    entries.map((name) =>
      stat(join(folder, name)).then(
        (info) => info.size,
        () => 0,
      ),
    ),
  );
  return sizes.reduce((sum, size) => sum + size, 0);
}

interface Use {
  count: number;
  ready?: Promise<void>;
  /** Set while the copy is being removed. */
  removal?: Promise<void>;
}

/**
 * Keeps one copy for each repo, apart from the others, for as long as a run may need it. There can
 * be only one of these for a folder, because it remembers which copies are in use.
 */
export class RepoCopies {
  readonly #folder: string;
  readonly #isNeeded: (repoId: string) => Promise<boolean>;
  readonly #uses = new Map<string, Use>();

  constructor(folder: string, isNeeded: (repoId: string) => Promise<boolean>) {
    this.#folder = folder;
    this.#isNeeded = isNeeded;
  }

  async use<T>(repoId: string, work: (copy: RepoCopy) => Promise<T>): Promise<T> {
    const name = hash(repoId);
    const folder = join(this.#folder, name);
    const use = this.#useOf(name);
    use.count++;
    try {
      await use.removal;
      const copy = new RepoCopy(folder);
      use.ready ??= (async () => {
        await mkdir(folder, { recursive: true, mode: 0o700 });
        await writeFile(join(folder, "id"), repoId);
        await copy.prepare();
      })();
      await use.ready.catch((error: unknown) => {
        delete use.ready;
        throw error;
      });
      return await work(copy);
    } finally {
      use.count--;
    }
  }

  /** Deletes each copy that no run needs any more. One that is in use, or in doubt, stays. */
  async tidy(): Promise<void> {
    const names = await readdir(this.#folder).catch(() => []);
    for (const name of names.filter((found) => /^[0-9a-f]{32}$/.test(found))) {
      const use = this.#useOf(name);
      if (use.count > 0 || use.removal) continue;
      const folder = join(this.#folder, name);
      // Whoever wants it meanwhile waits. A run is recorded before it asks for its code, so one that
      // this does not see yet has nothing here.
      use.removal = (async () => {
        const repoId = await readFile(join(folder, "id"), "utf8").catch(() => undefined);
        if (repoId !== undefined && (await this.#isNeeded(repoId))) return;
        delete use.ready;
        await remove(folder);
      })()
        .catch((error: unknown) => {
          console.error("Could not tidy up a copy of a repo:", error);
        })
        .finally(() => {
          delete use.removal;
        });
      await use.removal;
    }
  }

  #useOf(name: string): Use {
    const use = this.#uses.get(name) ?? { count: 0 };
    this.#uses.set(name, use);
    return use;
  }
}
