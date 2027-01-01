import { setTimeout } from "node:timers/promises";

import {
  applyRunEvent,
  IllegalRunEventError,
  removeSecrets,
  type NewRunEvent,
  type RunEventType,
  type RunState,
} from "@artisan/core";
import {
  inTransaction,
  readArtifact,
  readRunEvents,
  readRunFeed,
  recordAgentText,
  recordRunEvent,
  saveArtifact,
  saveBrief,
  SecretInIdError,
  StaleBriefError,
  UnfinishedWorkError,
} from "@artisan/db";
import { describe, expect, it } from "vitest";

import { briefOf } from "../../core/test/brief-of.ts";
import { examples } from "../../core/test/examples.ts";
import { everySecret, MARK, secrets } from "../../core/test/secrets.ts";
import { useDatabase } from "./test-database.ts";

const { pool } = useDatabase();

type Payload<T extends RunEventType> = Extract<NewRunEvent, { type: T }>["payload"];

/** The shared example of an event, for another run and with some of its payload replaced. */
const example = <T extends RunEventType>(
  runId: string,
  type: T,
  payload: Partial<Payload<T>> = {},
) => {
  const base = examples[type];
  return { ...base, runId, payload: { ...base.payload, ...payload } } as NewRunEvent;
};

const record = (event: NewRunEvent) => inTransaction(pool, (tx) => recordRunEvent(tx, event));
const recordBrief = (runId: string, event: (version: number) => NewRunEvent) =>
  inTransaction(pool, async (tx) => {
    const version = await saveBrief(tx, runId, briefOf("Add CSV export"));
    return recordRunEvent(tx, event(version));
  });

const createRun = (runId: string) => record(example(runId, "run.created"));
const draftBrief = (runId: string) =>
  recordBrief(runId, (briefVersion) => example(runId, "run.brief_ready", { briefVersion }));
const editBrief = (runId: string, replaces: number) =>
  recordBrief(runId, (version) => example(runId, "brief.edited", { version, replaces }));
const startRunning = async (runId: string) => {
  await createRun(runId);
  await draftBrief(runId);
  await record(example(runId, "run.approved"));
  await record(example(runId, "task.created"));
};

const one = async (sql: string, runId: string): Promise<unknown> =>
  (await pool.query<Record<string, unknown>>(sql, [runId])).rows[0];
const runRow = (runId: string) => one("select * from run where id = $1", runId);
const attemptRow = (runId: string) => one("select * from attempt where run_id = $1", runId);
const checkRow = (runId: string) => one("select * from check_result where run_id = $1", runId);
const seqs = async (runId: string) => (await readRunEvents(pool, runId)).map((event) => event.seq);
const upTo = (n: number) => Array.from({ length: n }, (_, index) => index + 1);

describe("a failed write", () => {
  it("leaves neither the state change nor the event", async () => {
    await createRun("rollback");
    await draftBrief("rollback");
    const before = await runRow("rollback");

    const failed = inTransaction(pool, async (tx) => {
      await recordRunEvent(tx, example("rollback", "run.approved"));
      throw new Error("the server broke");
    });
    await expect(failed).rejects.toThrow("the server broke");

    expect(await runRow("rollback")).toEqual(before);
    expect(await seqs("rollback")).toEqual([1, 2]);
    expect((await record(example("rollback", "run.approved"))).seq).toBe(3);
  });

  it("leaves nothing when the event itself cannot be stored", async () => {
    await startRunning("bad-task");
    const before = await runRow("bad-task");
    // The attempt exists only in another run, so the last insert fails after the run was updated.
    await startRunning("other");
    await record(example("other", "attempt.started"));

    await expect(record(example("bad-task", "steer.delivered"))).rejects.toThrow(/foreign key/);
    expect(await runRow("bad-task")).toEqual(before);
    expect(await seqs("bad-task")).toEqual([1, 2, 3, 4]);
  });

  it("refuses an illegal event or an invalid one without writing", async () => {
    await createRun("illegal");
    await expect(record(example("illegal", "run.sent_back"))).rejects.toThrow(IllegalRunEventError);
    await expect(
      record({ ...example("illegal", "run.stopped"), version: 2 } as never),
    ).rejects.toThrow(/version/);
    await expect(record(example("never-created", "run.stopped"))).rejects.toThrow(
      IllegalRunEventError,
    );
    expect(await seqs("illegal")).toEqual([1]);
  });

  it.each([
    ["our own check", "attempt.finished", /no unfinished attempt/],
    ["the database", "steer.delivered", /foreign key/],
  ] as const)(
    "leaves nothing when %s refuses it and the caller carries on",
    async (_, type, problem) => {
      const id = `caught-${type}`;
      await createRun(id);
      const before = await runRow(id);
      await inTransaction(pool, async (tx) => {
        await expect(recordRunEvent(tx, example(id, type))).rejects.toThrow(problem);
      });
      expect(await runRow(id)).toEqual(before);
      expect((await record(example(id, "budget.warned"))).seq).toBe(2);
      expect(await seqs(id)).toEqual([1, 2]);
    },
  );

  it("refuses to write once the transaction has ended", async () => {
    const ended = await inTransaction(pool, (tx) => Promise.resolve({ tx }));
    const write = recordRunEvent(ended.tx, example("too-late", "run.created"));
    await expect(write).rejects.toThrow(/already ended/);
    await expect(saveBrief(ended.tx, "too-late", briefOf("Late"))).rejects.toThrow(/already ended/);
    expect(await runRow("too-late")).toBeUndefined();
  });
});

describe("parallel writers", () => {
  it("number events with no gaps or repeats, even when some fail", async () => {
    await createRun("parallel");
    const results = await Promise.allSettled(
      upTo(150).map((n) =>
        inTransaction(pool, async (tx) => {
          const event = await recordRunEvent(tx, example("parallel", "budget.warned"));
          if (n % 3 === 0) throw new Error("fails after writing");
          return event.seq;
        }),
      ),
    );
    const returned = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    expect(returned.sort((a, b) => a - b)).toEqual(upTo(101).slice(1));

    const events = await readRunEvents(pool, "parallel");
    expect(events.map((event) => event.seq)).toEqual(upTo(101));
    const times = events.map((event) => event.at);
    expect(times).toEqual([...times].sort());
    expect(await runRow("parallel")).toMatchObject({ last_seq: 101 });
  });

  it("create a run only once", async () => {
    const results = await Promise.allSettled(upTo(5).map(() => createRun("created-once")));
    const refused = results.flatMap((r) => (r.status === "rejected" ? [r.reason as unknown] : []));
    expect(refused).toHaveLength(4);
    for (const error of refused) expect(error).toBeInstanceOf(IllegalRunEventError);
    expect(await seqs("created-once")).toEqual([1]);
  });

  it("take turns, so a run is approved only once", async () => {
    await createRun("approved-once");
    await draftBrief("approved-once");
    const approve = () => record(example("approved-once", "run.approved"));
    const results = await Promise.allSettled(upTo(5).map(approve));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await seqs("approved-once")).toEqual([1, 2, 3]);
  });

  it("take turns even inside one transaction", async () => {
    await createRun("one-client");
    await inTransaction(pool, (tx) =>
      Promise.all([
        recordRunEvent(tx, example("one-client", "run.stop_requested")),
        recordRunEvent(tx, example("one-client", "budget.warned")),
      ]),
    );
    expect(await seqs("one-client")).toEqual([1, 2, 3]);
    expect(await runRow("one-client")).toMatchObject({ requested: "stop", last_seq: 3 });
  });

  it("save nothing when one of several writes in a transaction fails", async () => {
    await createRun("one-fails");
    const before = await runRow("one-fails");
    const work = inTransaction(pool, (tx) =>
      Promise.all([
        recordRunEvent(tx, example("one-fails", "run.sent_back")),
        recordRunEvent(tx, example("one-fails", "run.stop_requested")),
        recordRunEvent(tx, example("one-fails", "budget.warned")),
      ]),
    );
    await expect(work).rejects.toThrow(IllegalRunEventError);
    expect(await runRow("one-fails")).toEqual(before);
    expect(await seqs("one-fails")).toEqual([1]);
  });

  it.each([0, 30])(
    "save nothing when a write starts %i ms after another one failed",
    async (pause) => {
      const id = `late-${String(pause)}`;
      await createRun(id);
      const before = await runRow(id);
      let late: Promise<unknown> | undefined;
      const work = inTransaction(pool, (tx) => {
        late = saveBrief(tx, id, briefOf("Late")).then(async () => {
          if (pause > 0) await setTimeout(pause);
          return recordRunEvent(tx, example(id, "run.stop_requested"));
        });
        return Promise.all([recordRunEvent(tx, example(id, "run.sent_back")), late]);
      });
      await expect(work).rejects.toThrow(IllegalRunEventError);

      // These reuse the connection the late write was meant for, and must not notice it.
      const others = Promise.all(
        upTo(5).map(() =>
          inTransaction(pool, async (tx) => {
            await setTimeout(50);
            return (await tx.query("select 1")).rowCount;
          }),
        ),
      );
      // With no pause it can still join the transaction, and is then undone with the rest.
      if (pause > 0) await expect(late).rejects.toThrow(/already ended/);
      expect(await others).toEqual([1, 1, 1, 1, 1]);
      expect(await runRow(id)).toEqual(before);
      expect(await seqs(id)).toEqual([1]);
    },
  );

  it("cannot both edit the same brief", async () => {
    await createRun("two-edits");
    await draftBrief("two-edits");
    const results = await Promise.allSettled([
      editBrief("two-edits", 1),
      editBrief("two-edits", 1),
    ]);
    const refused = results.flatMap((r) => (r.status === "rejected" ? [r.reason as unknown] : []));
    expect(refused).toEqual([expect.any(StaleBriefError)]);
    const briefs = await pool.query("select version from brief where run_id = 'two-edits'");
    expect(briefs.rows).toEqual([{ version: 1 }, { version: 2 }]);
  });
});

describe("the log", () => {
  it("replays to the stored state at every step", async () => {
    const id = "replay";
    const steps: (() => Promise<unknown>)[] = [
      () => createRun(id),
      () => record(example(id, "run.pause_requested")),
      () => record(example(id, "run.paused", { resumeTo: "drafting", reason: "requested" })),
      () => record(example(id, "run.resumed", { to: "drafting" })),
      () => draftBrief(id),
      () => editBrief(id, 1),
      () => record(example(id, "run.approved", { briefVersion: 2 })),
      () => record(example(id, "task.created")),
      () => record(example(id, "attempt.started")),
      () => record(example(id, "sandbox.created")),
      () => record(example(id, "agent.action_started")),
      () => record(example(id, "spend.recorded")),
      () => record(example(id, "attempt.finished")),
      () => record(example(id, "run.checks_started")),
      () => record(example(id, "check.started")),
      () => record(example(id, "check.finished")),
      () => record(example(id, "run.stop_requested")),
      () => record(example(id, "run.stopped")),
    ];

    for (const step of steps) {
      await step();
      const events = await readRunEvents(pool, id);
      const state = events.reduce<RunState | null>(applyRunEvent, null);
      expect(await runRow(id)).toMatchObject({
        status: state?.status,
        requested: state && "requested" in state ? state.requested : null,
        resume_to: state && "resumeTo" in state ? state.resumeTo : null,
        last_seq: events.length,
      });
    }
    expect(await seqs(id)).toEqual(upTo(steps.length));
  });

  it("returns exactly what was recorded, from after a given seq", async () => {
    await startRunning("read");
    const recorded = await record(example("read", "attempt.started"));
    expect(recorded).toMatchObject(example("read", "attempt.started"));
    expect(await readRunEvents(pool, "read", 4)).toEqual([recorded]);
    expect(await readRunEvents(pool, "read", 5)).toEqual([]);
  });

  it("cannot be changed, and neither can a brief", async () => {
    await createRun("fixed");
    await draftBrief("fixed");
    for (const table of ["event", "brief"]) {
      const change = `update ${table} set run_id = 'x' where run_id = 'fixed'`;
      await expect(pool.query(change)).rejects.toThrow(/append-only/);
      const remove = `delete from ${table} where run_id = 'fixed'`;
      await expect(pool.query(remove)).rejects.toThrow(/append-only/);
      await expect(pool.query(`truncate ${table} cascade`)).rejects.toThrow(/append-only/);
    }
  });
});

describe("briefs and limits", () => {
  it("refuses to approve any version but the latest", async () => {
    await createRun("stale");
    await draftBrief("stale");
    await editBrief("stale", 1);
    await expect(record(example("stale", "run.approved", { briefVersion: 1 }))).rejects.toThrow(
      StaleBriefError,
    );
    const limits = { microUsd: 5_000_000, minutes: 90, sandboxes: 2 };
    await record(example("stale", "run.approved", { briefVersion: 2, limits }));
    expect(await runRow("stale")).toMatchObject({
      latest_brief_version: 2,
      approved_brief_version: 2,
      limit_micro_usd: "5000000",
      limit_minutes: "90",
      limit_sandboxes: "2",
    });
  });

  it("refuses a brief whose content was not saved", async () => {
    await createRun("no-brief");
    await expect(record(example("no-brief", "run.brief_ready"))).rejects.toThrow(/foreign key/);
    expect(await seqs("no-brief")).toEqual([1]);
  });

  it("changes the limits", async () => {
    await createRun("limits");
    const limits = { microUsd: 7, minutes: 8, sandboxes: 9 };
    await record(example("limits", "run.limits_changed", { limits }));
    expect(await runRow("limits")).toMatchObject({
      limit_micro_usd: "7",
      limit_minutes: "8",
      limit_sandboxes: "9",
    });
  });
});

describe("attempts and checks", () => {
  it("keeps an attempt's highest reported cost, including after it finished", async () => {
    await startRunning("spend");
    const spend = (totalMicroUsd: number) =>
      record(
        example("spend", "spend.recorded", {
          totalMicroUsd,
          tokens: { input: totalMicroUsd, output: 0, cacheRead: 0, cacheWrite: 0 },
        }),
      );
    await expect(spend(1)).rejects.toThrow(/attempt-1/);

    await record(example("spend", "attempt.started"));
    await spend(300);
    await spend(300);
    await spend(200);
    expect(await attemptRow("spend")).toMatchObject({
      task_id: "task-1",
      reserved_micro_usd: "500000",
      spent_micro_usd: "300",
      tokens: { input: 300 },
      outcome: null,
    });

    await record(example("spend", "attempt.finished"));
    await spend(400);
    expect(await attemptRow("spend")).toMatchObject({
      spent_micro_usd: "400",
      outcome: "completed",
      commit: "a".repeat(40),
      transcript: { id: "log-1", mediaType: "text/plain" },
      question: null,
      failure: null,
    });
    await expect(record(example("spend", "attempt.finished"))).rejects.toThrow(/attempt-1/);
  });

  it("stores why an attempt failed", async () => {
    await startRunning("failure");
    await record(example("failure", "attempt.started"));
    const failure = { code: "model_unavailable", message: "The model API is down" } as const;
    const finished = { ...examples["attempt.finished"], runId: "failure" };
    await record({ ...finished, payload: { outcome: "failed", failure } });
    expect(await attemptRow("failure")).toMatchObject({ outcome: "failed", failure });
    expect((await readRunEvents(pool, "failure")).at(-1)?.payload).toEqual({
      outcome: "failed",
      failure,
    });
  });

  it("stores a check's result once", async () => {
    await startRunning("check");
    await expect(record(example("check", "check.finished"))).rejects.toThrow(/check-1/);
    await record(example("check", "run.checks_started"));
    await record(example("check", "check.started"));
    expect(await checkRow("check")).toMatchObject({ command: "pnpm check", result: null });

    await record(example("check", "check.finished"));
    expect(await checkRow("check")).toMatchObject({
      result: "failed",
      exit_code: "1",
      duration_ms: "9000",
      log: { id: "log-1" },
    });
    const pass = example("check", "check.finished", { result: "passed", exitCode: 0 });
    await expect(record(pass)).rejects.toThrow(/check-1/);
  });
});

it("refuses to pause or stop a run until its work has ended", async () => {
  const id = "unfinished";
  await startRunning(id);
  await record(example(id, "attempt.started"));
  for (const type of ["run.paused", "run.stopped"] as const) {
    await expect(record(example(id, type))).rejects.toThrow(UnfinishedWorkError);
  }
  await record(example(id, "attempt.finished"));
  await record(example(id, "run.checks_started"));
  await record(example(id, "check.started"));
  await expect(record(example(id, "run.stopped"))).rejects.toThrow(UnfinishedWorkError);
  await record(example(id, "check.finished"));
  await record(example(id, "run.stopped"));
});

it("refuses impossible rows even from other code", async () => {
  await startRunning("constraints");
  await record(example("constraints", "attempt.started"));
  await record(example("constraints", "run.checks_started"));
  await record(example("constraints", "check.started"));
  const refused = [
    "update run set status = 'paused' where id = $1",
    "update run set resume_to = 'running' where id = $1",
    "update run set status = 'stopped', requested = 'stop' where id = $1",
    `update check_result set finished_at = now(), duration_ms = 1, result = 'passed'
     where run_id = $1`,
    "update check_result set result = 'could_not_run' where run_id = $1",
    "update attempt set finished_at = now(), outcome = 'failed' where run_id = $1",
    `update attempt set failure = '{"code": "other", "message": "x"}' where run_id = $1`,
  ];
  for (const sql of refused) {
    await expect(pool.query(sql, ["constraints"]), sql).rejects.toThrow(/check constraint/);
  }
});

describe("secrets", () => {
  const stored = async (table: string) => {
    const { rows } = await pool.query<{ row: string }>(`select t::text as row from ${table} t`);
    return rows.map(({ row }) => row).join("\n");
  };

  it("are removed from events and from the tables they are copied to", async () => {
    await startRunning("secrets");
    await record(example("secrets", "attempt.started"));
    const question = `Is this right? ${everySecret}`;
    const { payload } = await record(
      example("secrets", "attempt.finished", { outcome: "needs_input", question }),
    );
    expect(JSON.stringify(payload)).toContain("Is this right? token is [removed]");
    expect(JSON.stringify(payload)).not.toContain(MARK);
    expect(await stored("event")).not.toContain(MARK);
    expect(await stored("attempt")).toContain("[removed]");
    expect(await stored("attempt")).not.toContain(MARK);
  });

  it("are removed from every part of a brief", async () => {
    await createRun("secret-brief");
    const brief = briefOf(everySecret);
    const from = { kind: "quoted", source: "s1", quote: everySecret } as const;
    brief.criteria = [{ id: "a1", text: everySecret, from }];
    brief.sources = [{ id: "s1", kind: "text", label: everySecret, trust: "user" }];
    await inTransaction(pool, (tx) => saveBrief(tx, "secret-brief", brief));
    expect(await stored("brief")).toContain("[removed]");
    expect(await stored("brief")).not.toContain(MARK);
  });

  it("are refused as ids, because a changed id would point to nothing", async () => {
    const [, token = ""] = secrets["a GitHub token"] ?? [];
    await expect(record(example(token, "run.created"))).rejects.toThrow(SecretInIdError);
    await createRun("secret-id");
    for (const event of [
      example("secret-id", "steer.sent", { messageId: token }),
      { ...example("secret-id", "run.stopped"), actor: { kind: "user", id: token } } as NewRunEvent,
    ]) {
      const refused = record(event);
      await expect(refused).rejects.toThrow(SecretInIdError);
      await expect(refused).rejects.not.toThrow(MARK);
    }
  });

  it("are removed from artifacts, also where the start is cut off", async () => {
    await createRun("artifacts");
    const save = (id: string, content: Uint8Array, keepLast?: number) =>
      saveArtifact(pool, "artifacts", {
        id,
        mediaType: "text/plain",
        content,
        ...(keepLast !== undefined && { keepLast }),
      });
    const [, token = ""] = secrets["a GitHub token"] ?? [];
    await save("cut", Buffer.from(`${token} the end`), 20);
    expect(Buffer.from((await readArtifact(pool, "artifacts", "cut")) ?? []).toString()).toBe(
      " the end",
    );
    // Also where the bytes of a letter would each be read as a character of their own.
    await save("every", Buffer.from(everySecret));
    const every = Buffer.from((await readArtifact(pool, "artifacts", "every")) ?? []).toString();
    expect(every).not.toContain(MARK);
    expect(every).toBe(removeSecrets(everySecret));
    // Everything else stays as it is, whatever its bytes are.
    const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
    await save("bytes", bytes);
    expect(new Uint8Array((await readArtifact(pool, "artifacts", "bytes")) ?? [])).toEqual(bytes);
  });
});

describe("what an agent writes", () => {
  const write = (runId: string, number: number, text: string) =>
    inTransaction(pool, (tx) =>
      recordAgentText(tx, runId, {
        attemptId: examples["attempt.started"].attemptId,
        number,
        text,
      }),
    );
  const startAttempt = async (runId: string) => {
    await startRunning(runId);
    await record(example(runId, "attempt.started"));
  };
  const feed = async (runId: string, seq = 0, part = 0) =>
    (await readRunFeed(pool, runId, { seq, part })).map((item) =>
      "event" in item ? item.event.seq : `${String(item.text.afterSeq)}-${String(item.text.part)}`,
    );

  it("keeps its place among the events, and can be read on from any point", async () => {
    await startAttempt("words");
    await write("words", 1, "One");
    await write("words", 2, "Two");
    await record(example("words", "agent.action_started"));
    await write("words", 3, "Three");

    const all = [1, 2, 3, 4, 5, "5-1", "5-2", 6, "6-1"];
    expect(await feed("words")).toEqual(all);
    expect(await feed("words", 5)).toEqual(all.slice(5));
    expect(await feed("words", 5, 1)).toEqual(all.slice(6));
    expect(await feed("words", 6, 1)).toEqual([]);
    // It is not in the log, so nothing that is worked out from the log can depend on it.
    expect(await seqs("words")).toEqual(upTo(6));
  });

  it("is stored once, however often it is sent", async () => {
    await startAttempt("words-again");
    await write("words-again", 1, "One");
    await write("words-again", 1, "One");
    await write("words-again", 2, "Two");
    expect(await feed("words-again", 5)).toEqual(["5-1", "5-2"]);
  });

  it("takes turns with the events, so that nothing turns up behind a reader", async () => {
    await startAttempt("words-turns");
    let numbers = 0;
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        i % 2 === 0
          ? write("words-turns", ++numbers, "Words")
          : record(example("words-turns", "spend.recorded")),
      ),
    );
    const seen = await feed("words-turns", 5);
    expect(new Set(seen).size).toBe(20);
    expect(await seqs("words-turns")).toEqual(upTo(15));
  });

  it("has no known secret in it, and cannot be changed", async () => {
    await startAttempt("words-secret");
    const [, token = ""] = secrets["a GitHub token"] ?? [];
    await write("words-secret", 1, `Use ${token}`);
    const [item] = await readRunFeed(pool, "words-secret", { seq: 5, part: 0 });
    expect(item).toMatchObject({ text: { text: "Use [removed]" } });
    await expect(pool.query("update agent_text set text = 'x'")).rejects.toThrow("append-only");
  });
});
