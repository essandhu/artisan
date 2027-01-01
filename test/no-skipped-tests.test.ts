import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, expect, it } from "vitest";

import config from "../vitest.config.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
let folder: string;
beforeEach(async () => {
  // Inside the workspace, so that the tests in it can import Vitest.
  folder = await mkdtemp(join(root, "node_modules", ".artisan-skips-"));
});
afterEach(() => rm(folder, { recursive: true }));

/** Runs a test file in each of the workspace's projects, which keep their other settings. */
async function run(code: string, ci: string) {
  const config = `
    import { defineConfig } from "vitest/config";
    import config from "../../vitest.config.ts";
    const files = { include: ["*.test.ts"], exclude: [], globalSetup: [] };
    const projects = config.test.projects.map((project) => (
      { ...project, test: { ...project.test, ...files } }
    ));
    export default defineConfig({ test: { ...config.test, root: import.meta.dirname, projects } });`;
  await writeFile(join(folder, "vitest.config.ts"), config);
  await writeFile(
    join(folder, "a.test.ts"),
    `import { expect, it } from "vitest"; it("works", () => { expect(1).toBe(1); }); ${code}`,
  );
  const vitest = join(root, "node_modules", "vitest", "vitest.mjs");
  const { status, stdout, stderr } = spawnSync(process.execPath, [vitest, "run"], {
    cwd: folder,
    env: { ...process.env, CI: ci, GITHUB_ACTIONS: "", NO_COLOR: "1", FORCE_COLOR: undefined },
    encoding: "utf8",
  });
  return { status, output: stdout + stderr };
}

it.each([
  'it.skip("later", () => { expect(1).toBe(1); });',
  'it.skipIf(true)("later", () => { expect(1).toBe(1); });',
  'it.todo("later");',
  'it("later", (test) => { test.skip(); });',
])("fails in CI for %s", async (code) => {
  const { status, output } = await run(code, "true");
  expect(status).toBe(1);
  expect(output).toContain("a.test.ts > later");
});

it("fails for a test that checks nothing, except in a browser", async () => {
  const { status, output } = await run('it("later", () => {});', "");
  expect(status).toBe(1);
  const projects = config.test?.projects?.length ?? 0;
  expect(output).toMatch(new RegExp(`Tests +${String(projects - 1)} failed`));
});

it("passes in CI when every test ran, and elsewhere also when one was skipped", async () => {
  expect((await run("", "true")).status).toBe(0);
  expect((await run('it.skip("later", () => {});', "")).status).toBe(0);
});
