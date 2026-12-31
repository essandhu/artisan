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

/** The files of a commit, as `git ls-tree -r -z` lists them, by path. */
export function readTree(listing: Buffer): Map<string, { mode: string }> {
  const entries = listing.toString("latin1").split("\0").filter(Boolean);
  return new Map(
    entries.map((entry) => {
      const tab = entry.indexOf("\t");
      return [entry.slice(tab + 1), { mode: entry.slice(0, 6) }];
    }),
  );
}

/** Any spelling that some system takes for `.git`, whose content git itself would trust. */
const isGitFolder = (name: string) => {
  const plain = name
    .normalize("NFKC")
    .replace(/[\p{Cf}\p{Mn}]/gu, "")
    .replace(/[ .]+$|:.*$/g, "")
    .toLowerCase();
  return plain === ".git" || /^git~\d+$/.test(plain);
};

function readPath(raw: string): string {
  const path = Buffer.from(raw, "latin1").toString("utf8");
  const isSafe =
    repoPathSchema.safeParse(path).success &&
    Buffer.from(path).toString("latin1") === raw &&
    !path.includes("\\") &&
    !path.split("/").some(isGitFolder);
  if (!isSafe) throw new Error(`The agent left a file whose name is not allowed: ${show(path)}`);
  return path;
}

const show = (path: string) => JSON.stringify(path.slice(0, 200));

/**
 * Whether a link stays in the repo wherever its folders lead. `..` counts only at the start, where
 * the folders above are real ones. After another name it could go up from wherever a link leads.
 */
function staysInside(path: string, target: string): boolean {
  if (target === "" || /^\/|\\|\0|^[A-Za-z]:/.test(target)) return false;
  const names = target.split("/");
  let up = 0;
  while (names[up] === "..") up++;
  const rest = names.slice(up);
  return up < path.split("/").length && !rest.includes("..") && !rest.some(isGitFolder);
}

/**
 * Reads the files that an agent changed from what a sandbox printed. All of it is untrusted, so it
 * throws unless every path and link plainly stays inside the repo.
 */
export function readChanges(
  printed: Buffer,
  base: Map<string, { mode: string }>,
  limits: ChangeLimits,
): Change[] {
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

  const submodules = [...base].flatMap(([path, { mode }]) => (mode === SUBMODULE ? [path] : []));
  const seen = new Set<string>();
  const check = (raw: string) => {
    const path = readPath(raw);
    if (seen.has(raw)) throw new Error(`The sandbox listed ${show(path)} twice`);
    seen.add(raw);
    if (submodules.some((folder) => `${raw}/`.startsWith(`${folder}/`))) {
      throw new Error(`${show(path)} belongs to a submodule, which cannot be changed`);
    }
    return path;
  };

  const changes: Change[] = deleted.map((path) => {
    check(path);
    if (!base.has(path)) throw new Error("The sandbox deleted a file that was never there");
    return { path, mode: null };
  });
  let offset = lineEnd + 1;
  for (const { path: raw, mode, size } of files) {
    const path = check(raw);
    const content = printed.subarray(offset, offset + size);
    if (content.length !== size) throw new Error("The sandbox sent less than it said");
    offset += size;
    if (mode === LINK && !staysInside(path, content.toString("utf8"))) {
      throw new Error(`The agent left a link that leads outside the repo: ${show(path)}`);
    }
    changes.push({ path: raw, mode, content });
  }
  if (offset !== printed.length) throw new Error("The sandbox sent more than it said");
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
