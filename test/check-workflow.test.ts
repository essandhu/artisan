import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";

import config from "../vitest.config.ts";

interface Job {
  needs?: string[];
  if?: string;
  strategy?: { matrix: { tests: string[] } };
  steps: { id?: string; run?: string }[];
}
const file = new URL("../.github/workflows/check.yml", import.meta.url);
const { jobs } = parse(await readFile(file, "utf8")) as { jobs: Record<string, Job> };

/** On Windows, `bash` may start WSL, which gets neither these variables nor these paths. */
const hasNoBash = process.platform === "win32";

/** Runs one of the workflow's own scripts as GitHub does, and returns its output file. */
async function runStep(job: string, id: string, cwd: string, env: Record<string, string>) {
  const script = jobs[job]?.steps.find((step) => step.id === id)?.run;
  if (script === undefined) throw new Error(`${job} has no step ${id}`);
  const output = join(cwd, ".git-output");
  await writeFile(output, "");
  await promisify(execFile)("bash", ["-eo", "pipefail", "-c", script], {
    cwd,
    env: { ...process.env, ...env, GITHUB_OUTPUT: output },
  });
  return readFile(output, "utf8");
}

let folder: string;
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "artisan-check-"));
});
afterEach(() => rm(folder, { recursive: true }));

it("runs every group of tests", () => {
  const groups = config.test?.projects?.map((project) =>
    typeof project === "object" && "test" in project ? project.test.name : project,
  );
  expect(jobs["tests"]?.strategy?.matrix.tests.toSorted()).toEqual(groups?.toSorted());
});

it("waits for every other job before it gives the result", () => {
  const others = Object.keys(jobs).filter((name) => name !== "check");
  expect(jobs["check"]?.needs?.toSorted()).toEqual(others.toSorted());
  // Without this, GitHub skips the job when another fails, and counts a skipped job as passed.
  expect(jobs["check"]?.if).toBe("always()");
});

describe.skipIf(hasNoBash)("the result", () => {
  const result = (results: string, documentsOnly: string) =>
    runStep("check", "result", folder, { RESULTS: results, DOCUMENTS_ONLY: documentsOnly });

  it.each([
    ["success success success", "false"],
    ["success success skipped", "true"],
  ])("passes for %s when documents only is %s", async (results, documentsOnly) => {
    await expect(result(results, documentsOnly)).resolves.toBe("");
  });

  it.each([
    ["success success skipped", "false"],
    ["failure success skipped", ""],
    ["success failure success", "false"],
    ["success failure skipped", "true"],
    ["success success cancelled", "true"],
  ])("fails for %s when documents only is %s", async (results, documentsOnly) => {
    await expect(result(results, documentsOnly)).rejects.toThrow("Command failed");
  });
});

describe.skipIf(hasNoBash)("a change to documents only", () => {
  const git = (...args: string[]) =>
    promisify(execFile)("git", ["-c", "user.name=a", "-c", "user.email=a@example.com", ...args], {
      cwd: folder,
      // A person's own settings could sign these commits or run hooks.
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });
  async function commit(files: Record<string, string>) {
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(folder, path)), { recursive: true });
      await writeFile(join(folder, path), content);
    }
    await git("add", "--all");
    await git("commit", "--quiet", "--allow-empty", "--message=change");
  }
  const decide = (event = "pull_request", base = "main") =>
    runStep("changes", "documents", folder, { GITHUB_EVENT_NAME: event, GITHUB_BASE_REF: base });

  beforeEach(async () => {
    await git("init", "--quiet");
    await commit({ "src/a.ts": "a long enough line to be seen as the same file\n" });
  });

  it("is one that touches nothing else", async () => {
    await commit({ "README.md": "1", "CLAUDE.md": "1", "docs/design.md": "1", "docs/a/b.md": "1" });
    expect(await decide()).toBe("documents-only=true\n");
  });

  it.each([
    ["code next to a document", { "docs/a.md": "1", "src/b.ts": "1" }],
    ["a document among the code", { "packages/a/README.md": "1" }],
    ["another kind of file in docs", { "docs/a.ts": "1" }],
    ["the workflow", { ".github/workflows/check.yml": "1" }],
    ["nothing", {}],
  ])("is not one that touches %s", async (_, files) => {
    await commit(files);
    expect(await decide()).toBe("documents-only=false\n");
  });

  it("is not one that turns code into a document", async () => {
    await mkdir(join(folder, "docs"));
    await git("mv", "src/a.ts", "docs/a.md");
    await commit({});
    expect(await decide()).toBe("documents-only=false\n");
  });

  // A pull request can be moved to main later, and keeps the result it got on another branch.
  it.each([
    ["push", ""],
    ["pull_request", "some-branch"],
  ])("gets every check on a %s to '%s'", async (event, base) => {
    await commit({ "docs/a.md": "1" });
    expect(await decide(event, base)).toBe("documents-only=false\n");
  });
});
