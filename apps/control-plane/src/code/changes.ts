import { repoPathSchema } from "@artisan/core";
import { z } from "zod";

/** What an agent did to one file. `path` holds the bytes of the name, one in each character. */
export type Change =
  { path: string; mode: FileMode; content: Buffer } | { path: string; mode: null };

const FILE_MODES = ["100644", "100755", "120000"] as const;
type FileMode = (typeof FILE_MODES)[number];
const LINK = "120000";
const SUBMODULE = "160000";

/** Keep this the same as what in-sandbox.ts prints. */
const headerSchema = z.strictObject({
  files: z.array(
    z.strictObject({ path: z.string(), mode: z.enum(FILE_MODES), size: z.int().nonnegative() }),
  ),
  deleted: z.array(z.string()),
});

export interface ChangeLimits {
  /** How many files may have changed. */
  files: number;
  /** How large they may be together. */
  bytes: number;
}

/** The commit that a sandbox was given. Names hold bytes, as in `Change`. */
export interface Base {
  /** The mode and hash of each file, by its path. */
  files: Map<string, { mode: string; hash: string }>;
  /** Where each link leads, by its path. */
  links: Map<string, string>;
}

/** Reads what `git ls-tree -r -z` prints. */
export function readTree(listing: Buffer): Base["files"] {
  const entries = listing.toString("latin1").split("\0").filter(Boolean);
  return new Map(
    entries.map((entry) => {
      const tab = entry.indexOf("\t");
      const [mode = "", , hash = ""] = entry.slice(0, tab).split(" ");
      return [entry.slice(tab + 1), { mode, hash }];
    }),
  );
}

/** Which of these are links. */
export const linksIn = (files: Base["files"]) =>
  [...files].flatMap(([path, { mode, hash }]) => (mode === LINK ? [{ path, hash }] : []));

/** A name without what some systems leave out when they look it up. */
const plainName = (name: string) =>
  name
    .normalize("NFKC")
    .replace(/[\p{Cf}\p{Mn}]/gu, "")
    // Windows leaves out the name of a stream first, and then what is at the end.
    .replace(/:.*$/s, "")
    .replace(/[ .]+$/, "")
    .toLowerCase();
/** Any spelling that some system takes for `.git`, whose content git itself would trust. */
const isGitFolder = (name: string) => /^(\.git|git~\d+)$/.test(plainName(name));
/** Git refuses to check out a commit in which this file is a link. */
const isModulesFile = (name: string) =>
  /^(\.gitmodules|gitmod~\d+|gi7eba~\d+)$/.test(plainName(name));

function readPath(raw: string): string {
  const path = Buffer.from(raw, "latin1").toString("utf8");
  const isSafe =
    repoPathSchema.safeParse(path).success &&
    Buffer.from(path).toString("latin1") === raw &&
    !path.includes("\\") &&
    path.split("/").length <= MAX_DEPTH &&
    path.split("/").every((name) => !isTooLong(name) && !isGitFolder(name));
  if (!isSafe) throw new Error(`The agent left a file whose name is not allowed: ${show(path)}`);
  return path;
}

const isTooLong = (name: string) => Buffer.byteLength(name) > MAX_NAME_BYTES;

const show = (path: string) => JSON.stringify(path.slice(0, 200));

/**
 * Whether where a link leads is plainly in the repo. `..` counts only at the start, where the
 * folders above are real ones. After another name it could go up from wherever a link leads.
 */
function staysInside(path: string, target: string, effort: Effort): boolean {
  if (Buffer.byteLength(target) > MAX_TARGET_BYTES) return false;
  if (target === "" || /^\/|\\|\0|^[A-Za-z]:/.test(target)) return false;
  const names = target.split("/");
  effort.spend(names.length);
  if (names.some(isTooLong)) return false;
  let up = 0;
  while (names[up] === "..") up++;
  const rest = names.slice(up);
  return up < path.split("/").length && !rest.includes("..") && !rest.some(isGitFolder);
}

/** Systems give up after about this many links in a row. */
const MAX_LINKS = 40;
/** What Linux allows. Longer ones can only be meant to keep the harness busy. */
const MAX_TARGET_BYTES = 4095;
const MAX_NAME_BYTES = 255;
/** How many folders deep a changed file may be. */
const MAX_DEPTH = 100;
/** How many names may be looked at for one save, over all of its links. Takes about a second. */
const MAX_LOOKUPS = 2_000_000;

/** Bounds the work of one save, during which the harness can do nothing else. */
class Effort {
  #lookups = 0;

  spend(names: number): void {
    this.#lookups += names;
    if (this.#lookups > MAX_LOOKUPS) {
      throw new Error("The repo's links are too many or too long");
    }
  }
}

/** The links of a repo, by the folders they are in, so that a lookup takes one name and not a path. */
class LinkTree {
  readonly #root: LinkNode = { below: new Map() };

  constructor(links: Map<string, string>) {
    for (const [path, target] of links) {
      let node = this.#root;
      for (const name of path.split("/")) {
        const next = node.below.get(name) ?? { below: new Map() };
        node.below.set(name, next);
        node = next;
      }
      node.target = target;
    }
  }

  /** Whether following a link, and every link on its way, leads out of the repo. */
  leadsOutside(link: string, effort: Effort): boolean {
    // Where it is, from the top. A folder without links below it is not in the tree.
    const at: (LinkNode | undefined)[] = [this.#root];
    // The next name is the last one here.
    const left = link.split("/").reverse();
    for (let followed = 0; ;) {
      const name = left.pop();
      if (name === undefined) return false;
      effort.spend(1);
      if (name === "" || name === ".") continue;
      if (name === "..") {
        if (at.length === 1) return true;
        at.pop();
        continue;
      }
      const next = at.at(-1)?.below.get(name);
      if (next?.target === undefined) {
        at.push(next);
        continue;
      }
      if (next.target.startsWith("/")) return true;
      if (++followed > MAX_LINKS) return false;
      for (const part of next.target.split("/").reverse()) left.push(part);
    }
  }
}

interface LinkNode {
  below: Map<string, LinkNode>;
  target?: string;
}

/**
 * Also looks at the links that the agent did not touch, because a new link can go through one of
 * them, and one of them can lead elsewhere once a folder on its way is a link.
 */
function requireLinksInside(base: Base, changes: Change[], effort: Effort): void {
  const links = new Map(base.links);
  for (const { path, ...change } of changes) {
    links.delete(path);
    if (change.mode === LINK) links.set(path, change.content.toString("latin1"));
  }
  const before = new LinkTree(base.links);
  const after = new LinkTree(links);
  for (const [path, target] of links) {
    if (!after.leadsOutside(path, effort)) continue;
    const isOld = base.links.get(path) === target && before.leadsOutside(path, effort);
    if (!isOld) throw outsideError(path);
  }
}

/** Git would drop a file to make room for a folder of the same name, and what was checked with it. */
function requireSeparate(base: Base, changes: Change[]): void {
  const files = new Set(base.files.keys());
  for (const { path, mode } of changes) {
    if (mode === null) files.delete(path);
    else files.add(path);
  }
  for (const path of files) {
    for (let end = path.indexOf("/"); end >= 0; end = path.indexOf("/", end + 1)) {
      if (files.has(path.slice(0, end))) {
        throw new Error("The sandbox listed a file and a folder with the same name");
      }
    }
  }
}

const outsideError = (path: string) =>
  new Error(
    `The agent left a link that leads outside the repo: ${show(Buffer.from(path, "latin1").toString("utf8"))}`,
  );

/**
 * Reads the files that an agent changed from what a sandbox printed. All of it is untrusted, so it
 * throws unless every path and link plainly stays inside the repo.
 */
export function readChanges(printed: Buffer, base: Base, limits: ChangeLimits): Change[] {
  const lineEnd = printed.indexOf("\n");
  let header: z.infer<typeof headerSchema>;
  try {
    header = headerSchema.parse(JSON.parse(printed.subarray(0, lineEnd).toString("utf8")));
  } catch {
    throw new Error("The sandbox did not say plainly which files changed");
  }
  const { files, deleted } = header;
  const count = files.length + deleted.length;
  const bytes = files.reduce((sum, { size }) => sum + size, 0);
  if (count > limits.files || bytes > limits.bytes) {
    throw new Error(
      `The agent changed ${String(count)} files with ${megabytes(bytes)} MB in them, and at most ${String(limits.files)} files with ${megabytes(limits.bytes)} MB can be saved.${mostlyIn(files)}`,
    );
  }

  const submodules = [...base.files].flatMap(([path, { mode }]) =>
    mode === SUBMODULE ? [path] : [],
  );
  const seen = new Set<string>();
  const check = (raw: string) => {
    const path = readPath(raw);
    if (seen.has(raw)) throw new Error(`The sandbox listed ${show(path)} twice`);
    seen.add(raw);
    // Also a file in place of a folder that holds one.
    const isOver = (a: string, b: string) => `${b}/`.startsWith(`${a}/`);
    if (submodules.some((folder) => isOver(folder, raw) || isOver(raw, folder))) {
      throw new Error(`${show(path)} belongs to a submodule, which cannot be changed`);
    }
    return path;
  };

  const changes: Change[] = deleted.map((path) => {
    check(path);
    if (!base.files.has(path)) throw new Error("The sandbox deleted a file that was never there");
    return { path, mode: null };
  });
  const effort = new Effort();
  let offset = lineEnd + 1;
  for (const { path: raw, mode, size } of files) {
    const path = check(raw);
    const content = printed.subarray(offset, offset + size);
    if (content.length !== size) throw new Error("The sandbox sent less than it said");
    offset += size;
    if (mode === LINK) {
      if (!staysInside(path, content.toString("utf8"), effort)) throw outsideError(raw);
      if (isModulesFile(path.split("/").at(-1) ?? "")) {
        throw new Error(`${show(path)} must not be a link, because git would refuse the commit`);
      }
    }
    changes.push({ path: raw, mode, content });
  }
  if (offset !== printed.length) throw new Error("The sandbox sent more than it said");
  requireSeparate(base, changes);
  requireLinksInside(base, changes, effort);
  return changes;
}

const megabytes = (bytes: number) => (bytes / 1_000_000).toFixed(1);

/** Often one folder holds nearly everything, such as installed packages that git does not ignore. */
function mostlyIn(files: { path: string; size: number }[]): string {
  const counts = new Map<string, number>();
  for (const { path } of files) {
    const [folder = "", ...rest] = path.split("/");
    if (rest.length > 0) counts.set(folder, (counts.get(folder) ?? 0) + 1);
  }
  const [most] = [...counts].sort(([, a], [, b]) => b - a);
  return most && most[1] > files.length / 2
    ? ` Most are in ${show(Buffer.from(most[0], "latin1").toString("utf8"))}, which .gitignore could leave out.`
    : "";
}
