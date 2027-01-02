import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { NewRunEvent, RunEventType } from "@artisan/core";
import { inTransaction, recordRunEvent, saveBrief } from "@artisan/db";
import { recordings, type Recording } from "@artisan/runner";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

import { briefOf } from "../../../packages/core/test/brief-of.ts";
import { examples } from "../../../packages/core/test/examples.ts";
import { useDatabase } from "../../../packages/db/test/test-database.ts";
import { Evidence } from "../dev/evidence.ts";
import type { KeySearch } from "../dev/key-search.ts";

const database = useDatabase();
let folder = "";
let runId = "";
let count = 0;
let said: string[] = [];
// One for all, because each program also looks at the runs of the tests before.
beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "evidence-"));
});
afterAll(() => rm(folder, { recursive: true }));
beforeEach(() => {
  runId = `evidence-${String(++count)}`;
  said = [];
});
afterEach(() => {
  vi.restoreAllMocks();
});

const record = (
  type: RunEventType,
  { payload = {}, attemptId = "attempt-1", run = runId } = {},
) => {
  const example = examples[type];
  return inTransaction(database.pool, (tx) =>
    recordRunEvent(tx, {
      ...{ ...example, runId: run },
      ...("attemptId" in example && { attemptId, actor: { kind: "system", id: "workflow" } }),
      payload: { ...example.payload, ...payload },
    } as NewRunEvent),
  );
};
const read = async (kind: string): Promise<unknown> =>
  JSON.parse(await readFile(join(folder, `${runId}${kind}.json`), "utf8"));

const startAttempt = async (attemptId: string) => {
  await record("attempt.started", { attemptId });
  await record("sandbox.created", { attemptId, payload: { sandboxId: attemptId } });
  await database.pool.query(
    `insert into model_request
       (id, run_id, attempt_id, model, max_micro_usd, micro_usd, ended_at)
     values ($1 || $2, $1, $2, 'model', 1, 1, now())`,
    [runId, attemptId],
  );
};
const begin = async () => {
  await record("run.created", { payload: { repoId: "repo-1" } });
  await inTransaction(database.pool, (tx) => saveBrief(tx, runId, briefOf("Work")));
  await record("run.brief_ready");
  await record("run.approved");
  await record("task.created");
  await startAttempt("attempt-1");
};
const pause = async (attemptId = "attempt-1") => {
  await record("sandbox.ended", { attemptId, payload: { sandboxId: attemptId } });
  await record("attempt.finished", { attemptId, payload: { outcome: "interrupted" } });
  await record("run.paused");
};

/** One program, which has heard only these agents. */
const program = (
  heard: string[],
  searches: KeySearch[] = [],
  beforeSaving: (runId?: string) => void = () => {},
  since = new Date(0),
) => {
  const [timeline] = recordings.succeeds.attempts;
  return new Evidence({
    ...{ pool: database.pool, folder, model: "model", web: "http://localhost:3000" },
    since,
    runner: {
      recordingOf(title, run): Recording | null {
        beforeSaving(run[0]?.runId);
        if (heard.length === 0 || !timeline) return null;
        const attempts = heard.map((attemptId) => ({ ...timeline, attemptId }));
        return { version: 1, title, run, attempts };
      },
    },
    search: () =>
      Promise.resolve(searches.shift() ?? { isComplete: true, found: [], megabytes: 1 }),
    say: (line) => said.push(line),
  });
};

it("keeps what was found and recorded before a restart", async () => {
  await begin();
  const first = program(
    ["attempt-1"],
    [
      { isComplete: false, found: ["processes"], megabytes: 1 },
      { isComplete: true, found: [], megabytes: 2 },
    ],
  );
  for (let looks = 0; looks < 3; looks++) await first.look();
  // The key was there, though the search that got to the end did not see it any more.
  const found = { attemptId: "attempt-1", isComplete: true, found: ["processes"] };
  expect(await read(".keys")).toMatchObject([found]);
  await pause();
  await first.look();

  await record("run.resumed");
  await startAttempt("attempt-2");
  const second = program(["attempt-2"]);
  await second.look();
  expect(await read(".keys")).toMatchObject([found, { attemptId: "attempt-2", found: [] }]);
  await pause("attempt-2");
  await second.look();
  const { attempts, run } = (await read("")) as Recording;
  expect(attempts.map(({ attemptId }) => attemptId)).toEqual(["attempt-1", "attempt-2"]);
  expect(run.filter(({ type }) => type === "run.paused")).toHaveLength(2);
});

it("keeps what a finished agent did when the program ends before its run does", async () => {
  await begin();
  const finish = async (attemptId: string) => {
    await record("sandbox.ended", { attemptId, payload: { sandboxId: attemptId } });
    await record("attempt.finished", { attemptId, payload: { outcome: "interrupted" } });
  };
  const heard: string[] = [];
  const first = program(heard);
  await first.look();
  heard.push("attempt-1");
  await finish("attempt-1");
  // A crash can come at any time after this.
  await first.look();
  const kept = async () => ((await read("")) as Recording).attempts.map((a) => a.attemptId);
  expect(await kept()).toEqual(["attempt-1"]);

  // This one has finished, but nothing says so yet when the program closes.
  await startAttempt("attempt-2");
  await first.look();
  heard.push("attempt-2");
  await first.look(AbortSignal.abort());
  expect(await kept()).toEqual(["attempt-1", "attempt-2"]);
});

it("does not say that it looked for the keys of a program before it", async () => {
  await begin();
  const all = { isComplete: true, found: [], megabytes: 1 };
  const searches = [all, all];
  // The agent was started before this program was.
  const evidence = program([], searches, undefined, new Date(Date.now() + 60_000));
  for (let looks = 0; looks < 3; looks++) await evidence.look();
  expect(await read(".keys")).toMatchObject([{ attemptId: "attempt-1", isComplete: false }]);
  expect(said.join("\n")).not.toContain("None of the real keys");
  // Another search would say no more.
  expect(searches).toHaveLength(1);
});

it("saves a run when the file of an earlier one cannot be read, and keeps that file", async () => {
  await begin();
  await pause();
  const edited = '{ "title": "Someone took a name out", }';
  await writeFile(join(folder, `${runId}.json`), edited);
  const logged = vi.spyOn(console, "error").mockReturnValue();
  await program(["attempt-1"]).look();
  expect(((await read("")) as Recording).attempts).toHaveLength(1);
  const aside = (await readdir(folder)).filter((name) => name.startsWith(`${runId}.unreadable-`));
  expect(aside).toHaveLength(1);
  expect(await readFile(join(folder, aside[0] ?? ""), "utf8")).toBe(edited);
  expect(logged.mock.calls.join()).toContain(aside[0]);
});

it("gives up on a sandbox that it cannot search to the end", async () => {
  await begin();
  const incomplete = { isComplete: false, found: [], megabytes: 1 };
  const searches = Array.from({ length: 10 }, () => incomplete);
  const evidence = program([], searches);
  for (let looks = 0; looks < 6; looks++) await evidence.look();
  expect(searches).toHaveLength(7);
});

it("saves a run that came to rest while no program ran, and only once", async () => {
  await begin();
  await pause();
  const ended = () => said.filter((line) => line.includes("Ended as paused")).length;
  // No agent of it was heard, so there is no recording to tell that it was saved.
  await program([]).look();
  expect(await read(".result")).toMatchObject({ status: "paused" });
  expect(ended()).toBe(1);
  // Nobody searched the sandbox of its agent, and the evidence says so.
  expect(await read(".keys")).toMatchObject([{ attemptId: "attempt-1", isComplete: false }]);
  expect(said.join("\n")).toContain("Could not search all of the sandbox of attempt-1");
  await program([]).look();
  expect(ended()).toBe(1);
});

it("tries again when a run could not be saved", async () => {
  await begin();
  await pause();
  const logged = vi.spyOn(console, "error").mockReturnValue();
  let failures = 2;
  const evidence = program(["attempt-1"], [], (id) => {
    if (id === runId && failures-- > 0) throw new Error("The disk is full");
  });
  for (let looks = 0; looks < 3; looks++) await evidence.look();
  expect(await read(".result")).toMatchObject({ status: "paused" });
  expect(((await read("")) as Recording).attempts).toHaveLength(1);
  // It is said once, and not at each look.
  expect(logged).toHaveBeenCalledTimes(1);
});

it("also saves a run after which many others were started", async () => {
  await begin();
  await pause();
  for (let i = 0; i < 101; i++) {
    await record("run.created", { run: `${runId}-${String(i)}`, payload: { repoId: "repo-1" } });
  }
  await program([]).look();
  expect(await read(".result")).toMatchObject({ status: "paused" });
});
