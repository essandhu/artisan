/**
 * Whether a path plainly names a file. A real system looks up every part of a path such as `a.txt/`
 * or `missing/../a.txt`, and may refuse it, so only a start such as `../` or `/` may be special.
 */
export const namesFile = (path: string): boolean =>
  path
    .replace(/^\/|^(\.\.?\/)+/, "")
    .split("/")
    .every((name) => name !== "" && name !== "." && name !== "..");

/** Throws before anything is written, so that one bad path does not leave half of the files. */
export function requireFilePaths(files: { path: string }[]): void {
  for (const { path } of files) {
    if (!namesFile(path)) throw new Error(`"${path}" does not plainly name a file`);
  }
}
