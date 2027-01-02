import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { fileChangeSchema, type FileChange } from "@artisan/core";

import type { Change } from "./changes.ts";
import { git, type GitOptions } from "./git.ts";

export const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 32);

interface CommitAbout {
  message: string;
  author: string;
}

/** Where to download a repo from. */
export interface Remote {
  url: string;
  branch: string;
  authorization?: string;
}

export interface DownloadLimits {
  /** How much one download may bring. */
  bytes: number;
  /** How large a copy may be, with all the work saved in it, for another download to start. */
  copyBytes: number;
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

  /** For the first use in this process, when no other git can be at work here. */
  async prepare(): Promise<void> {
    for (const name of await readdir(this.#folder)) {
      if (name.startsWith("new-")) await remove(join(this.#folder, name));
    }
    const existing = await stat(this.#git).catch(nothingIfGone);
    if (existing) {
      await removeLocks(this.#git);
      return;
    }
    // Appears all at once, so one that is there is complete.
    const made = join(this.#folder, `new-${randomUUID()}`);
    await initialise(made);
    await rename(made, this.#git);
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

  /** Returns the content of each of these, in the same order. */
  async read(hashes: string[]): Promise<Buffer[]> {
    const input = Buffer.from(hashes.map((name) => `${name}\n`).join(""));
    const printed = await this.run(["cat-file", "--batch"], { input });
    let offset = 0;
    return hashes.map(() => {
      // Before each one comes a line that ends with its size, and after it a line end.
      const start = printed.indexOf("\n", offset) + 1;
      const size = Number(printed.toString("latin1", offset, start).trim().split(" ").at(-1));
      offset = start + size + 1;
      return printed.subarray(start, start + size);
    });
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
      if ((await sizeOf(arriving)) > limits.bytes) {
        throw new Error(
          `The repo is larger than ${String(limits.bytes / 1_000_000)} MB, which is the most that can be downloaded`,
        );
      }
    };
    if ((await sizeOf(this.#git)) > limits.copyBytes) {
      throw new Error(
        `The work of unfinished runs on this repo takes up more than ${String(limits.copyBytes / 1_000_000)} MB. Finish or stop some of them first`,
      );
    }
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
      // A name of its own, because another download of this repo may end at the same moment.
      const name = `refs/artisan/arrived/${randomUUID()}`;
      await this.run(["fetch", "--quiet", "--no-tags", arriving, `+${newest}:${name}`], {
        protocol: "file",
      });
      return await this.#take(name);
    } finally {
      await remove(arriving);
    }
  }

  /** Everything needed to have this commit in another repo, as one file. */
  async pack(name: string, maxBytes: number): Promise<Buffer> {
    return this.run(["bundle", "create", "--quiet", "-", name], { maxBytes });
  }

  /** Makes a commit out of changes to another, without any of its files touching the disk. */
  async commit(base: string, changes: Change[], about: CommitAbout): Promise<string> {
    const parts: (string | Buffer)[] = [];
    for (const change of changes) {
      if (change.mode === null) {
        parts.push(`D ${quote(change.path)}\n`);
      } else {
        const { path, mode, content } = change;
        parts.push(`M ${mode} inline ${quote(path)}\ndata ${String(content.length)}\n`);
        parts.push(content, "\n");
      }
    }
    return this.#import(base, parts, about);
  }

  /** Makes a commit with the files of another one, and with this parent. */
  commitTree(parent: string, tree: string, about: CommitAbout): Promise<string> {
    return this.#import(parent, [`M 040000 ${tree} ""\n`], about);
  }

  async #import(
    parent: string,
    changes: (string | Buffer)[],
    { message, author }: CommitAbout,
  ): Promise<string> {
    const name = `refs/artisan/new/${randomUUID()}`;
    const text = Buffer.from(message);
    const parts = [
      `commit ${name}\ncommitter ${author} ${String(Math.floor(Date.now() / 1000))} +0000\n`,
      ...[`data ${String(text.length)}\n`, text, `\nfrom ${parent}\n`],
      ...[...changes, "done\n"],
    ];
    const input = Buffer.concat(parts.map((part) => Buffer.from(part)));
    await this.run(["fast-import", "--quiet", "--done", "--date-format=raw"], { input });
    return this.#take(name);
  }

  /** Returns the commit that a passing name stands for. Nothing here deletes a commit without one. */
  async #take(name: string): Promise<string> {
    const commit = await this.find(name);
    if (commit === undefined) throw new Error("Git made no commit");
    await this.run(["update-ref", "-d", name, commit]);
    return commit;
  }

  async parentOf(commit: string): Promise<string> {
    return (await this.run(["rev-parse", "--verify", `${commit}^`])).toString().trim();
  }

  /** Whether two commits differ in any of these files or folders. */
  async isChanged(commit: string, other: string, paths: string[]): Promise<boolean> {
    const args = ["diff-tree", "-r", "--name-only", "--no-renames", commit, other, "--", ...paths];
    return (await this.run(args)).length > 0;
  }

  /** What differs between two commits. Leaves out a name that is not valid text. */
  async changedFiles(before: string, after: string): Promise<FileChange[]> {
    const args = ["diff-tree", "-r", "--name-status", "--no-renames", "-z", before, after];
    const parts = (await this.run(args)).toString().split("\0");
    const files: FileChange[] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const change = ({ A: "added", D: "deleted" } as const)[parts[i] ?? ""] ?? "modified";
      const file = fileChangeSchema.safeParse({ path: parts[i + 1], change });
      if (file.success && !file.data.path.includes("\ufffd")) files.push(file.data);
    }
    return files;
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

/** A git that was killed leaves these, and every later one would then refuse to go on. */
async function removeLocks(folder: string): Promise<void> {
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    // There are many folders of objects, and git makes no locks in them.
    if (entry.isDirectory() && entry.name !== "objects") await removeLocks(path);
    else if (entry.isFile() && entry.name.endsWith(".lock")) await rm(path, { force: true });
  }
}

/** Counts what is there. Files and folders may come and go meanwhile. */
async function sizeOf(folder: string): Promise<number> {
  const entries = await readdir(folder, { withFileTypes: true }).catch(nothingIfGone);
  const sizes = await Promise.all(
    (entries ?? []).map(async (entry) => {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) return sizeOf(path);
      return (await stat(path).catch(nothingIfGone))?.size ?? 0;
    }),
  );
  return sizes.reduce((sum, size) => sum + size, 0);
}

function nothingIfGone(error: NodeJS.ErrnoException): undefined {
  if (error.code !== "ENOENT") throw error;
}

/** Says which repo a copy is of. Appears all at once, because `tidy` goes by it. */
async function writeId(folder: string, repoId: string): Promise<void> {
  const path = join(folder, "id");
  if ((await readFile(path, "utf8").catch(nothingIfGone)) === repoId) return;
  const written = join(folder, `new-${randomUUID()}`);
  await writeFile(written, repoId, { flush: true });
  await rename(written, path);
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
    // Git reads some paths from a folder other than this program's own.
    this.#folder = resolve(folder);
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
        await writeId(folder, repoId);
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
        // The id is there before anything else, so without one there is nothing to lose.
        const repoId = await readFile(join(folder, "id"), "utf8").catch(nothingIfGone);
        if (repoId !== undefined) {
          if (hash(repoId) !== name) throw new Error(`The id of the copy ${name} is damaged`);
          if (await this.#isNeeded(repoId)) return;
        }
        delete use.ready;
        // First out of the way, because half a copy would be worse than none.
        await rename(folder, join(this.#folder, `gone-${randomUUID()}`));
      })()
        .catch((error: unknown) => {
          console.error("Could not tidy up a copy of a repo:", error);
        })
        .finally(() => {
          delete use.removal;
        });
      await use.removal;
    }
    for (const name of await readdir(this.#folder).catch(() => [])) {
      if (!name.startsWith("gone-")) continue;
      await remove(join(this.#folder, name)).catch((error: unknown) => {
        console.error("Could not delete a copy of a repo:", error);
      });
    }
  }

  #useOf(name: string): Use {
    const use = this.#uses.get(name) ?? { count: 0 };
    this.#uses.set(name, use);
    return use;
  }
}
