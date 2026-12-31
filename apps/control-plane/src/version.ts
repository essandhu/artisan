import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { findPackageJSON } from "node:module";
import { pathToFileURL } from "node:url";

/** Folders and files that decide which steps a workflow takes, and what their saved results mean. */
export function workflowCode(): URL[] {
  const installed = ["@dbos-inc/dbos-sdk", "@dbos-inc/node-pg-datasource"].map((name) => {
    const path = findPackageJSON(name, import.meta.url);
    if (path === undefined) throw new Error(`${name} is not installed`);
    return pathToFileURL(path);
  });
  return [
    new URL("./", import.meta.url),
    new URL("./", import.meta.resolve("@artisan/core")),
    new URL("./", import.meta.resolve("@artisan/db")),
    ...installed,
  ];
}

/**
 * Names that code, so that DBOS never continues a workflow with steps other than the ones it began
 * with. It is worked out from the files, because a number would be forgotten.
 */
export async function sourceVersion(code = workflowCode()): Promise<string> {
  const hash = createHash("sha256");
  for (const url of code) {
    const names = url.pathname.endsWith("/") ? await filesIn(url) : [""];
    for (const name of names) {
      const content = await readFile(name === "" ? url : new URL(name, url));
      hash.update(`${name}\0${String(content.length)}\0`).update(content);
    }
  }
  return hash.digest("hex").slice(0, 16);
}

async function filesIn(folder: URL): Promise<string[]> {
  const entries = await readdir(folder, { withFileTypes: true });
  const names = await Promise.all(
    entries.map(async (entry) => {
      const name = encodeURIComponent(entry.name);
      if (!entry.isDirectory()) return [name];
      return (await filesIn(new URL(`${name}/`, folder))).map((below) => `${name}/${below}`);
    }),
  );
  return names.flat().sort();
}
