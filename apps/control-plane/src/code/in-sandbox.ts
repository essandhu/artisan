/**
 * Runs inside a sandbox, on the image's own Node and git, as the user that agents run as.
 * `git-code.ts` sends this file's text, so nothing may import it, and it may import only what Node
 * includes. An agent may have changed anything it uses, so the harness trusts none of its answers.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
  const submodules = [...base].flatMap(([path, is]) => (is.startsWith("160000") ? [path] : []));
  const isInSubmodule = (path: string) =>
    submodules.some((folder) => `${path}/`.startsWith(`${folder}/`));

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
      },
      maxBuffer: MAX_LISTING_BYTES,
      stdio: [input ? "pipe" : "ignore", "pipe", "inherit"],
      ...(input && { input }),
    });
  execFileSync("git", ["init", "--quiet", "--bare", "--template=", gitFolder], {
    stdio: ["ignore", "ignore", "inherit"],
  });

  const found = new Set<string>();
  /** Goes into folders that are repos of their own, which git lists only by name. */
  const findNew = (folder: string) => {
    const listed = git(
      ["ls-files", "--others", "--exclude-standard", "-z"],
      undefined,
      `./${folder}`,
    );
    for (const name of listed.toString("latin1").split("\0").filter(Boolean)) {
      const path = `${folder}${name}`;
      if (isInSubmodule(path)) continue;
      if (path.endsWith("/")) findNew(path);
      else found.add(path);
    }
  };
  findNew("");
  // Also those that the repo holds although it ignores them.
  for (const path of base.keys()) {
    if (!isInSubmodule(path) && isFile(path)) found.add(path);
  }

  const list = Buffer.from([...found].map((path) => `${path}\0`).join(""), "latin1");
  git(["update-index", "--add", "-z", "--stdin"], list);
  const changed: { path: string; mode: string; hash: string }[] = [];
  const kept = new Set<string>();
  const staged = git(["ls-files", "--stage", "-z"]).toString("latin1");
  for (const entry of staged.split("\0").filter(Boolean)) {
    const tab = entry.indexOf("\t");
    const path = entry.slice(tab + 1);
    const [mode = "", hash = ""] = entry.slice(0, tab).split(" ");
    kept.add(path);
    if (base.get(path) !== `${mode} ${hash}`) changed.push({ path, mode, hash });
  }
  const deleted = [...base.keys()].filter((path) => !kept.has(path) && !isInSubmodule(path));

  const hashes = Buffer.from(changed.map(({ hash }) => `${hash}\n`).join(""));
  const sizes = git(["cat-file", "--batch-check=%(objectsize)"], hashes).toString().split("\n");
  const files = changed.map(({ path, mode }, i) => ({ path, mode, size: Number(sizes[i]) }));
  process.stdout.write(`${JSON.stringify({ files, deleted })}\n`);

  const maxBytes = Number(rest[0]);
  if (files.reduce((sum, { size }) => sum + size, 0) <= maxBytes) {
    // Before each one comes a line that describes it, and after it a line end.
    const contents = git(["cat-file", "--batch"], hashes);
    let offset = 0;
    for (const { size } of files) {
      const start = contents.indexOf("\n", offset) + 1;
      process.stdout.write(contents.subarray(start, start + size));
      offset = start + size + 1;
    }
  }
  rmSync(gitFolder, { recursive: true });
  rmSync(file);
}

/** Whether there is a file or link, in folders that are real ones and not links. */
function isFile(path: string): boolean {
  const names = path.split("/");
  return names.every((_, i) => {
    const part = Buffer.from(names.slice(0, i + 1).join("/"), "latin1");
    const info = lstatSync(part, { throwIfNoEntry: false });
    if (i < names.length - 1) return info?.isDirectory() ?? false;
    return info !== undefined && (info.isFile() || info.isSymbolicLink());
  });
}
