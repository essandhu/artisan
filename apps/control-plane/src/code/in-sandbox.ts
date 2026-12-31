/**
 * Runs inside a sandbox, on the image's own Node and git, as the user that agents run as.
 * `git-code.ts` sends this file's text, so nothing may import it, and it may import only what Node
 * includes. An agent may have changed anything it uses, so the harness trusts none of its answers.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, readFileSync, readlinkSync, rmSync, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const MAX_LISTING_BYTES = 200_000_000;

const [action = "", file = "", ...rest] = process.argv.slice(1);
const env: NodeJS.ProcessEnv = { ...process.env, GIT_LFS_SKIP_SMUDGE: "1" };
if (spawnSync("git", ["--version"]).error) {
  console.error("The sandbox's image has no git");
  process.exit(1);
}
if (action === "load") load();
else save();

/** Makes the folder a repo that holds the commit in a bundle. It has no address to push to. */
function load() {
  const [ref = "", branch = ""] = rest;
  const git = (...args: string[]) => {
    execFileSync("git", args, { env, stdio: ["ignore", "ignore", "inherit"] });
  };
  git("init", "--quiet", "--template=", `--initial-branch=${branch}`);
  // Without these an agent could not commit.
  git("config", "user.name", "Agent");
  git("config", "user.email", "agent@artisan.invalid");
  git("fetch", "--quiet", "--no-tags", "--update-head-ok", file, `+${ref}:refs/heads/${branch}`);
  git("reset", "--quiet", "--hard", `refs/heads/${branch}`);
  rmSync(file);
}

/**
 * Prints what differs from a commit, of which `file` lists the files: a line of JSON, then the
 * content of each changed file. It uses a git folder of its own, so it does not matter what the
 * agent did to the repo's, or whether it committed anything.
 */
function save() {
  // One character for each byte, because a name need not be valid text.
  const base = new Map(
    readFileSync(file, "latin1")
      .split("\0")
      .filter(Boolean)
      .map((entry): [string, string] => {
        const tab = entry.indexOf("\t");
        const [mode = "", , hash = ""] = entry.slice(0, tab).split(" ");
        return [entry.slice(tab + 1), `${mode} ${hash}`];
      }),
  );
  const isSubmodule = (path: string) => base.get(path)?.startsWith("160000") ?? false;

  const gitFolder = mkdtempSync(join(tmpdir(), "artisan-save-"));
  const git = (args: string[], input?: Buffer, workTree = ".") =>
    execFileSync("git", ["-c", "core.quotePath=false", ...args], {
      cwd: Buffer.from(workTree, "latin1").toString(),
      env: {
        ...env,
        GIT_DIR: gitFolder,
        GIT_WORK_TREE: ".",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        // Git leaves the line endings of a file alone if the version before had the same ones, and
        // looks for that version here. Without it, an edited file may have all of them changed.
        GIT_ALTERNATE_OBJECT_DIRECTORIES: resolve(".git/objects"),
      },
      maxBuffer: MAX_LISTING_BYTES,
      stdio: [input ? "pipe" : "ignore", "pipe", "inherit"],
      ...(input && { input }),
    });
  execFileSync("git", ["init", "--quiet", "--bare", "--template=", gitFolder], {
    stdio: ["ignore", "ignore", "inherit"],
  });
  const inList = (paths: Iterable<string>) =>
    Buffer.from([...paths].map((path) => `${path}\0`).join(""), "latin1");
  const fromList = (list: Buffer) => list.toString("latin1").split("\0").filter(Boolean);

  const found = new Set<string>();
  const nested = new Set<string>();
  /** Goes into folders that are repos of their own, which git lists only by name. */
  const findNew = (folder: string, into: Set<string>) => {
    const args = ["ls-files", "--others", "--exclude-standard", "-z"];
    for (const name of fromList(git(args, undefined, `./${folder}`))) {
      const path = `${folder}${name}`;
      if (path.endsWith("/")) findNew(path, nested);
      else into.add(path);
    }
  };
  findNew("", found);
  // There, git knew nothing of what the folders above ignore.
  const ignored = new Set(fromList(findIgnored(git, inList(nested))));
  for (const path of nested) if (!ignored.has(path)) found.add(path);

  // Starts from the commit. What is as it was there is not looked at again, because git might want
  // to change its line endings.
  const files = [...base.keys()].filter((path) => !isSubmodule(path));
  const seed = files.map((path) => `${base.get(path) ?? ""}\t${path}`);
  git(["update-index", "-z", "--index-info"], inList(seed));
  const missing = files.filter((path) => !isFile(path));
  git(["update-index", "--force-remove", "-z", "--stdin"], inList(missing));
  const isMissing = new Set(missing);
  for (const path of files.filter((path) => !isMissing.has(path))) {
    const was = base.get(path) ?? "";
    // Also those that the repo holds although it ignores them.
    if (describe(path, was) === was) found.delete(path);
    else found.add(path);
  }
  // A submodule cannot be saved. These are only listed, so that the harness hears of the change.
  const inSubmodule = [...found].filter((path) =>
    path.split("/").some((_, i, names) => isSubmodule(names.slice(0, i + 1).join("/"))),
  );
  for (const path of inSubmodule) found.delete(path);

  // Skips one that has gone since, because an app that is still running may use such files.
  git(["update-index", "--add", "--remove", "-z", "--stdin"], inList(found));
  const changed: { path: string; mode: string; hash: string }[] = [];
  const kept = new Set<string>();
  for (const entry of fromList(git(["ls-files", "--stage", "-z"]))) {
    const tab = entry.indexOf("\t");
    const path = entry.slice(tab + 1);
    const [mode = "", hash = ""] = entry.slice(0, tab).split(" ");
    kept.add(path);
    if (base.get(path) !== `${mode} ${hash}`) changed.push({ path, mode, hash });
  }
  const deleted = [...base.keys()].filter((path) =>
    isSubmodule(path) ? !isFolder(path) : !kept.has(path),
  );

  const hashes = Buffer.from(changed.map(({ hash }) => `${hash}\n`).join(""));
  const sizes = git(["cat-file", "--batch-check=%(objectsize)"], hashes).toString().split("\n");
  const printed = changed.map(({ path, mode }, i) => ({ path, mode, size: Number(sizes[i]) }));
  const refused = inSubmodule.map((path) => ({ path, mode: "100644", size: 0 }));
  process.stdout.write(`${JSON.stringify({ files: [...refused, ...printed], deleted })}\n`);

  const maxBytes = Number(rest[0]);
  if (printed.reduce((sum, { size }) => sum + size, 0) <= maxBytes) {
    // Before each one comes a line that describes it, and after it a line end.
    const contents = git(["cat-file", "--batch"], hashes);
    let offset = 0;
    for (const { size } of printed) {
      const start = contents.indexOf("\n", offset) + 1;
      process.stdout.write(contents.subarray(start, start + size));
      offset = start + size + 1;
    }
  }
  rmSync(gitFolder, { recursive: true });
  rmSync(file);
}

/** Returns those of these paths that an ignore file in any folder above them leaves out. */
function findIgnored(git: (args: string[], input: Buffer) => Buffer, paths: Buffer): Buffer {
  try {
    return git(["check-ignore", "--no-index", "-z", "--stdin"], paths);
  } catch (error) {
    // This is how it says that there are none.
    if ((error as { status?: unknown }).status === 1) return Buffer.alloc(0);
    throw error;
  }
}

/** The mode and hash of a file with exactly the bytes it has now, as the listing gives them. */
function describe(path: string, like: string): string | undefined {
  const name = Buffer.from(path, "latin1");
  const info = lstatSync(name, { throwIfNoEntry: false });
  if (!info) return undefined;
  const isLink = info.isSymbolicLink();
  const content = isLink ? readlinkSync(name, { encoding: "buffer" }) : readFileSync(name);
  const mode = isLink ? "120000" : info.mode & 0o100 ? "100755" : "100644";
  const [, was = ""] = like.split(" ");
  const digest = createHash(was.length === 64 ? "sha256" : "sha1")
    .update(`blob ${String(content.length)}\0`)
    .update(content)
    .digest("hex");
  return `${mode} ${digest}`;
}

/** What is at a path, unless one of the folders above it is missing or a link. */
function look(path: string): Stats | undefined {
  const names = path.split("/");
  for (let i = 1; ; i++) {
    const part = Buffer.from(names.slice(0, i).join("/"), "latin1");
    const info = lstatSync(part, { throwIfNoEntry: false });
    if (i === names.length) return info;
    if (!info?.isDirectory()) return undefined;
  }
}

function isFolder(path: string): boolean {
  return look(path)?.isDirectory() ?? false;
}

function isFile(path: string): boolean {
  const info = look(path);
  return info !== undefined && (info.isFile() || info.isSymbolicLink());
}
