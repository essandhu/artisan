import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { SandboxRef } from "@artisan/core";
import { DockerSandboxProvider } from "@artisan/sandbox";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { useDatabase } from "../../../packages/db/test/test-database.ts";
import { TEST_IMAGE_WITH_GIT } from "../../../packages/sandbox/test/docker.ts";
import { git } from "../src/code/git.ts";
import { GitCode } from "../src/code/git-code.ts";
import { hash } from "../src/code/repo-copies.ts";
import { createOrigin } from "./origin.ts";
import { SETUP } from "./setup.ts";

// The first test may have to download the image, which is a large one.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 60_000 });

const FILES = {
  "README.md": "Hello\n",
  "src/app.ts": "1\n",
  "src/old.ts": "old\n",
  "docs/guide.md": "Guide\n",
  ".gitignore": "ignored/\n*.log\n",
  // Kept by the repo although it ignores such files.
  "kept.log": "kept\n",
  // Looks different in a folder than in a commit.
  ".gitattributes": "*.cmd text eol=crlf\n",
  "run.cmd": "echo\n",
};

const database = useDatabase();
const sandboxes = new DockerSandboxProvider();
const made: SandboxRef[] = [];
let folder: string;
let origin: Awaited<ReturnType<typeof createOrigin>>;
let code: GitCode;
beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "copies-"));
  origin = await createOrigin(FILES);
  code = new GitCode({
    ...{ sandboxes, folder, database: database.pool, url: () => origin.url },
    limits: { changes: { files: 50, bytes: 5_000_000 } },
  });
});
afterAll(async () => {
  code.close();
  await Promise.all(made.map((ref) => sandboxes.destroy(ref)));
  await origin.remove();
  await rm(folder, { recursive: true, force: true });
});

async function open(commit?: string): Promise<SandboxRef> {
  const ref = await sandboxes.create({
    ...SETUP.sandbox,
    source: { kind: "image", name: TEST_IMAGE_WITH_GIT },
    network: { allowedHosts: [], injectedCredentials: [] },
    maxMinutes: 5,
    idempotencyKey: randomUUID(),
  });
  made.push(ref);
  const key = { idempotencyKey: `${ref.id}/load`, repoId: "repo-1" };
  // Twice at once, as when a person opens the preview while the agent's code is loading.
  await Promise.all([1, 2].map(() => code.load(ref, { ...key, ...(commit && { commit }) })));
  return ref;
}
const save = (ref: SandboxRef) =>
  code.save(ref, { idempotencyKey: `${ref.id}/save`, repoId: "repo-1", branch: "artisan/run-1" });

/** Acts as the agent. */
async function run(ref: SandboxRef, script: string): Promise<string> {
  const command = { idempotencyKey: randomUUID(), argv: ["sh", "-ec", script], maxSeconds: 60 };
  let printed = "";
  for await (const chunk of sandboxes.output(await sandboxes.exec(ref, command), 0)) {
    if (chunk.kind === "output") printed += Buffer.from(chunk.data).toString();
    else if (chunk.code !== 0) throw new Error(printed);
  }
  return printed;
}
const show = async (...args: string[]) =>
  (await git(join(folder, hash("repo-1"), "repo.git"), args)).toString();
const changesIn = async (commit: string | null) =>
  (await show("diff-tree", "-r", "--no-renames", "--name-status", origin.first, commit ?? ""))
    .trim()
    .split("\n")
    .map((line) => line.replace("\t", " "));

it("puts the repo in a sandbox with its history, and nowhere to push to", async () => {
  const ref = await open();
  const printed = await run(
    ref,
    "cat README.md; git status --short --branch; git rev-parse HEAD; git remote; ls -A /tmp",
  );
  expect(printed).toBe(`Hello\n## main\n${origin.first}\n`);
  expect(await save(ref)).toBeNull();
});

it("saves everything the agent changed, whether it committed or not, under its own name", async () => {
  const ref = await open();
  await run(
    ref,
    `echo 2 > src/app.ts
    git commit --quiet --all --message 'Fix' --author 'Erick <erick@example.com>'
    echo new > 'src/new ü.ts'
    rm src/old.ts
    rm -r docs; echo now a file > docs
    chmod +x README.md
    ln -s src/app.ts link
    mkdir ignored; echo no > ignored/a; echo no > other.log
    echo changed > kept.log
    head -c 3000000 /dev/urandom > image.bin
    mkdir -p made/inner; cd made; git init --quiet; echo a > inner/a`,
  );
  const commit = await save(ref);
  expect(await changesIn(commit)).toEqual([
    "M README.md",
    "A docs",
    "D docs/guide.md",
    "A image.bin",
    "M kept.log",
    "A link",
    "A made/inner/a",
    "M src/app.ts",
    'A "src/new \\303\\274.ts"',
    "D src/old.ts",
  ]);
  expect(await show("log", "--format=%an %P", `${origin.first}..${commit ?? ""}`)).toBe(
    `Artisan ${origin.first}\n`,
  );

  // A check gets exactly this in a new sandbox, and the next save is compared with it.
  const next = await open(commit ?? "");
  const count = "stat -c %s image.bin; test -x README.md; readlink link; cat docs; git status -s";
  expect(await run(next, count)).toBe("3000000\nsrc/app.ts\nnow a file\n");
  expect(await save(next)).toBeNull();
});

it("saves the work of an agent that broke the repo's git folder or set traps in it", async () => {
  const removed = await open();
  await run(removed, "rm -rf .git; echo 2 > src/app.ts");
  expect(await changesIn(await save(removed))).toEqual(["M src/app.ts"]);

  const trapped = await open();
  await run(
    trapped,
    `git config filter.trap.clean 'echo trapped'
    git config core.excludesFile /workspace/README.md
    mkdir -p .git/info; echo '*.ts filter=trap' > .git/info/attributes
    git update-index --assume-unchanged README.md
    echo 3 > README.md; echo 2 > src/app.ts
    git config core.fsmonitor 'touch /workspace/ran'`,
  );
  const commit = await save(trapped);
  expect(await changesIn(commit)).toEqual(["M README.md", "M src/app.ts"]);
  expect(await show("show", `${commit ?? ""}:src/app.ts`)).toBe("2\n");
});

it("refuses links out of the repo, and does not read through them", async () => {
  const outside = await open();
  await run(outside, "ln -s /etc/passwd stolen");
  await expect(save(outside)).rejects.toThrow('leads outside the repo: "stolen"');

  const replaced = await open();
  await run(replaced, "mv src real; ln -s real src");
  expect(await changesIn(await save(replaced))).toEqual([
    "A real/app.ts",
    "A real/old.ts",
    "A src",
    "D src/app.ts",
    "D src/old.ts",
  ]);
});

it("refuses too much, and says where it is", async () => {
  const many = await open();
  await run(many, "mkdir node_modules; for i in $(seq 60); do echo > node_modules/$i; done");
  await expect(save(many)).rejects.toThrow(/60 files.*"node_modules"/);
  const large = await open();
  await run(large, "head -c 6000000 /dev/zero > zeros");
  await expect(save(large)).rejects.toThrow("6.0 MB");
});
