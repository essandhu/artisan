import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";

const folder = new URL("./", import.meta.url);

/**
 * Names the code in this folder, so that DBOS never continues a workflow with steps other than the
 * ones it began with. It is worked out from the files, because a number would be forgotten.
 */
export async function sourceVersion(): Promise<string> {
  const hash = createHash("sha256");
  for (const name of (await readdir(folder)).sort()) {
    hash.update(`${name}\0`).update(await readFile(new URL(name, folder)));
  }
  return hash.digest("hex").slice(0, 16);
}
