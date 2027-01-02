import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import type { NewRunEvent, RunEventType } from "@artisan/core";
import { inTransaction, recordRunEvent, saveBrief } from "@artisan/db";
import { recordings, type Recording } from "@artisan/runner";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

import { briefOf } from "../../../packages/core/test/brief-of.ts";
import { examples } from "../../../packages/core/test/examples.ts";
import { useDatabase } from "../../../packages/db/test/test-database.ts";
import { Evidence } from "../dev/evidence.ts";
import type { KeySearch } from "../dev/key-search.ts";
import { saveResult } from "../dev/run-results.ts";

const database = useDatabase();
let folder = "";
let runId = "";
let count = 0;
let said: string[] = [];
let signals: (AbortSignal | undefined)[] = [];
// One for all, because each program also looks at the runs of the tests before.
beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "evidence-"));
});
afterAll(() => rm(folder, { recursive: true }));
beforeEach(() => {
  runId = `evidence-${String(++count)}`;
  said = [];
  signals = [];
});
afterEach(async () => {
  vi.restoreAllMocks();
  // So that the next test does not search their sandboxes.
  await database.pool.query("update run set status = 'stopped', resume_to = null");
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

/** Claude is asked first, and has answered when `isAnswered`. */
const startAttempt = async (attemptId: string, isAnswered = true) => {
  await record("attempt.started", { attemptId });
  await record("sandbox.created", { attemptId, payload: { sandboxId: `${runId}/${attemptId}` } });
  await database.pool.query(
    `insert into model_request (id, run_id, attempt_id, model, max_micro_usd)
     values ($1 || $2, $1, $2, 'model', 1)`,
    [runId, attemptId],
  );
  if (isAnswered) await answer();
};
const answer = () =>
  database.pool.query(
    "update model_request set micro_usd = 1, ended_at = now() where run_id = $1 and ended_at is null",
    [runId],
  );
const begin = async (isAnswered = true) => {
  await record("run.created", { payload: { repoId: "repo-1" } });
  await inTransaction(database.pool, (tx) => saveBrief(tx, runId, briefOf("Work")));
  await record("run.brief_ready");
  await record("run.approved");
  await record("task.created");
  await startAttempt("attempt-1", isAnswered);
};
const pause = async (attemptId = "attempt-1") => {
  await record("sandbox.ended", { attemptId, payload: { sandboxId: `${runId}/${attemptId}` } });
  await record("attempt.finished", { attemptId, payload: { outcome: "interrupted" } });
  await record("run.paused");
};

const heardOnly =
  (heard: string[]) =>
  (title: string, run: Recording["run"]): Recording | null => {
    const [timeline] = recordings.succeeds.attempts;
    if (heard.length === 0 || !timeline) return null;
    const attempts = heard.map((attemptId) => ({ ...timeline, attemptId }));
    return { version: 1, title, run, attempts };
  };

/** One program, which has heard only these agents. */
const program = (
  heard: string[],
  searches: KeySearch[] = [],
  beforeSaving: (runId?: string) => void = () => {},
  since = new Date(0),
  search = () => Promise.resolve(searches.shift() ?? { isComplete: true, found: [], megabytes: 1 }),
) => {
  return new Evidence({
    ...{ pool: database.pool, folder, model: "model", web: "http://localhost:3000" },
    since,
    runner: {
      recordingOf(title, run) {
        beforeSaving(run[0]?.runId);
        return heardOnly(heard)(title, run);
      },
    },
    search: (_, signal) => {
      signals.push(signal);
      return search();
    },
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
    await record("sandbox.ended", { attemptId, payload: { sandboxId: `${runId}/${attemptId}` } });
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

it("searches only once Claude has answered, and so once the real key was used", async () => {
  await begin(false);
  const evidence = program([]);
  await evidence.look();
  expect(signals).toEqual([]);
  await answer();
  const { signal } = new AbortController();
  await evidence.look(signal);
  expect(await read(".keys")).toMatchObject([{ attemptId: "attempt-1", isComplete: true }]);
  // Else closing the program would wait for the search.
  expect(signals).toEqual([signal]);
});

it("lets a sandbox end only after it is searched, however fast its agent is", async () => {
  await begin();
  const started = Promise.withResolvers<undefined>();
  const search = Promise.withResolvers<KeySearch>();
  const incomplete = { isComplete: false, found: [], megabytes: 1 };
  const searches = [search.promise, Promise.resolve(incomplete)];
  const evidence = program([], [], undefined, undefined, () => {
    started.resolve(undefined);
    return searches.shift() ?? Promise.resolve({ ...incomplete, isComplete: true });
  });
  const looking = evidence.look();
  await started.promise;
  let hasEnded = false;
  const ending = evidence.finishSearch(`${runId}/attempt-1`).then(() => {
    hasEnded = true;
  });
  await delay(50);
  expect(hasEnded).toBe(false);
  // Also one that has to be tried again.
  search.resolve(incomplete);
  await Promise.all([looking, ending]);
  expect(await read(".keys")).toMatchObject([{ attemptId: "attempt-1", isComplete: true }]);
});

it("does not keep a sandbox from ending when it cannot be searched or the program closes", async () => {
  await begin();
  const logged = vi.spyOn(console, "error").mockReturnValue();
  let searches = 0;
  const evidence = program([], [], undefined, undefined, () => {
    searches++;
    return Promise.reject(new Error("Docker is gone"));
  });
  await evidence.finishSearch(`${runId}/attempt-1`, AbortSignal.abort());
  await evidence.finishSearch("the sandbox of a check");
  expect(searches).toBe(0);
  await evidence.finishSearch(`${runId}/attempt-1`);
  expect(searches).toBe(1);
  expect(logged).toHaveBeenCalledTimes(1);
});

it("does not mix two runs that are saved under one name", async () => {
  const save = async (attemptId: string) => {
    await begin();
    const recordingOf = heardOnly([attemptId]);
    const of = { pool: database.pool, runner: { recordingOf }, runId, folder };
    await saveResult({ ...of, name: "trial", title: "Trial" });
    return JSON.parse(await readFile(join(folder, "trial.json"), "utf8")) as Recording;
  };
  await save("attempt-1");
  runId = `evidence-${String(++count)}`;
  const { attempts } = await save("attempt-2");
  expect(attempts.map(({ attemptId }) => attemptId)).toEqual(["attempt-2"]);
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
