import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { Notebook } from "../dev/hosts/notebook.ts";
import { StandIn } from "../dev/hosts/stand-in.ts";
import { tryHost, type Job } from "../dev/hosts/trial.ts";
import { docker, TEST_IMAGE_WITH_GIT } from "./docker.ts";
import { hostWith, moduleFor, STAND_IN, type Flaw, type Settings } from "./hosts/pretend-host.ts";

// `pnpm try:hosts` with a host made of containers. It has to notice what would make a host unsafe or
// useless, because a person reads only its report.

vi.setConfig({ testTimeout: 90_000, hookTimeout: 200_000 });

const KEY = "made-up-5f2b1c7e9a3d4f60";
let folder: string;
let job: Job;

beforeAll(async () => {
  await docker("pull", "--quiet", TEST_IMAGE_WITH_GIT);
  folder = await mkdtemp(join(tmpdir(), "try-hosts-"));
  await mkdir(join(folder, "app-main"));
  await writeFile(join(folder, "app-main/number.txt"), "1\n");
  await promisify(execFile)("tar", ["czf", "code.tar.gz", "app-main"], { cwd: folder });
  job = {
    code: await readFile(join(folder, "code.tar.gz")),
    change: Buffer.from("--- a/number.txt\n+++ b/number.txt\n@@ -1 +1 @@\n-1\n+2\n"),
    installCommand: "echo yes > installed.txt",
    checkCommand: "grep 2 number.txt && grep yes installed.txt",
    registry: "registry.test",
  };
});
afterAll(async () => {
  await rm(folder, { recursive: true, force: true });
});

const PARTS = ["images", "round 1", "reattach", "key", "forward", "docker", "ends by itself"];

/** Does all parts, or only one on a host with a flaw. */
async function run({ only, flaw, checkCommand }: RunOptions = {}) {
  const own = await mkdtemp(join(folder, "run-"));
  const file = join(own, "notes.json");
  const done = PARTS.filter((part) => only !== undefined && part !== only);
  await writeFile(
    file,
    JSON.stringify({
      ...{ host: "Pretend", sandboxes: [], snapshots: [] },
      parts: Object.fromEntries(done.map((part) => [part, { result: "done before" }])),
    }),
  );
  const standIn = new StandIn(KEY, 2);
  const settings: Settings = { folder: own, flaw, standInPort: await standIn.listen(0) };
  const host = hostWith(settings);
  const notebook = await Notebook.open(host, file, 3 * 3600);
  try {
    const failed = await tryHost({
      ...{ host, notebook, rounds: 1, key: KEY, standIn, standInUrl: STAND_IN },
      hostModule: moduleFor(settings),
      job: { ...job, ...(checkCommand !== undefined && { checkCommand }) },
      ...{ shortSeconds: 4, lateSeconds: 4, say: () => undefined },
    });
    return { failed, notes: notebook.notes, left: await host.cleanUp() };
  } finally {
    standIn.close();
  }
}
interface RunOptions {
  only?: string;
  flaw?: Flaw;
  checkCommand?: string;
}

it.concurrent("does every part on a host that works, and leaves nothing behind", async () => {
  const { failed, notes, left } = await run();
  expect(notes.parts).toMatchObject({
    "round 1": { result: { user: "node", snapshots: [{ kind: "files" }] } },
    reattach: {
      result: {
        outcome: "No line was lost",
        whileRunning: { firstLine: 1, missing: 0, repeated: 0, exitCode: 7 },
        afterEnd: { firstLine: 1, missing: 0, repeated: 0, exitCode: 7 },
      },
    },
    key: { result: { nodeWorks: true } },
  });
  expect(failed).toEqual([]);
  expect(left).toBe(0);
  expect(notes.snapshots).toEqual([]);
  expect(JSON.stringify(notes)).not.toContain(KEY);
});

it.concurrent.each<[part: string, flaw: Flaw, says: RegExp]>([
  ["key", "key in a file", /key was found/],
  ["key", "key in shared memory", /key was found/],
  ["key", "key in a process", /key was found/],
  ["key", "no key added", /did not arrive/],
  ["key", "one host open", /Reached without being listed: https:\/\/8\.8\.8\.8/],
  ["key", "open by address", /Reached without being listed: https:\/\/one\.one\.one\.one/],
  ["round 1", "snapshot without a file", /Files are missing or different/],
  ["key", "refusals get lost", /never refused/],
  ["forward", "answers get lost", /did not get the answer.*Bad gateway/s],
  ["reattach", "command ends early", /ended the command/],
  ["reattach", "cannot be picked up", /No such command/],
  ["reattach", "another exit code", /exit code 0 and not 7/],
  ["ends by itself", "never ends", /Still running/],
])("fails %s on a host with this flaw: %s", async (only, flaw, says) => {
  const { failed, notes, left } = await run({ only, flaw });
  expect(failed).toEqual([only]);
  expect(notes.parts[only]).toEqual({ error: expect.stringMatching(says) as string });
  expect(left).toBe(0);
});

it.concurrent("counts the lines that a host does not repeat to the next process", async () => {
  const { notes } = await run({ only: "reattach", flaw: "output only from now on" });
  const { result } = notes.parts["reattach"] as {
    result: { whileRunning: { firstLine: number; missing: number }; outcome: string };
  };
  expect(result.outcome).toMatch(/^LINES WERE LOST.*file in the sandbox was complete/);
  expect(result.whileRunning.firstLine).toBeGreaterThan(1);
  expect(result.whileRunning.missing).toBe(result.whileRunning.firstLine - 1);
});

it.concurrent("keeps a round when the host refuses only one kind of snapshot", async () => {
  const { failed, notes } = await run({ only: "round 1", flaw: "no snapshot of files only" });
  expect(failed).toEqual([]);
  expect(notes.parts["round 1"]).toMatchObject({
    result: {
      secondsToCheck: expect.any(Number) as number,
      snapshots: [
        { kind: "files", refused: "400: snapshot_filesystem_only_disabled" },
        { kind: "all", secondsToFirstCommand: expect.any(Number) as number },
      ],
    },
  });
});

it.concurrent("fails a round whose check fails, with what the check said", async () => {
  const checkCommand = "echo $((3 - 2)) of 9 tests failed; exit 1";
  const { failed, notes } = await run({ only: "round 1", checkCommand });
  expect(failed).toEqual(["round 1"]);
  expect(notes.parts["round 1"]).toEqual({
    error: expect.stringContaining("1 of 9 tests failed") as string,
  });
});
