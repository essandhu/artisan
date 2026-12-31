import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, beforeEach, expect, it } from "vitest";

import { sourceVersion, workflowCode } from "../src/version.ts";

let folder: string;
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "version-"));
});
afterEach(() => rm(folder, { recursive: true }));

it("covers everything whose results a workflow saves, and DBOS itself", () => {
  const paths = workflowCode().map(({ href }) => href);
  for (const part of [
    "apps/control-plane/src/",
    "packages/core/src/",
    "packages/db/src/",
    "@dbos-inc/dbos-sdk/package.json",
    "@dbos-inc/node-pg-datasource/package.json",
  ]) {
    expect(paths.filter((path) => path.endsWith(part))).toHaveLength(1);
  }
});

it("changes with any file, also in a folder below, and with nothing else", async () => {
  const code = [pathToFileURL(`${folder}/`)];
  await mkdir(join(folder, "below"));
  await writeFile(join(folder, "a.ts"), "1");
  await writeFile(join(folder, "below", "b.ts"), "1");
  const before = await sourceVersion(code);
  expect(await sourceVersion(code)).toBe(before);

  await writeFile(join(folder, "below", "b.ts"), "2");
  const after = await sourceVersion(code);
  expect(after).not.toBe(before);

  await writeFile(join(folder, "a.ts"), "2");
  expect(await sourceVersion(code)).not.toBe(after);
});
