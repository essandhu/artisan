import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

import { DEFAULT_LIMITS, type ControlPlane } from "@artisan/control-plane";
import { inTransaction, readRunBudget, readRunFeed, recordRunEvent, saveBrief } from "@artisan/db";
import { afterEach, expect, it } from "vitest";

import { briefOf } from "../../../packages/core/test/brief-of.ts";
import { useDatabase } from "../../../packages/db/test/test-database.ts";
import { serveWorld } from "./remote.ts";
import { useRuns } from "./runs.ts";
import { paidBy, SETUP } from "./setup.ts";
import { agent, finished, usage, World } from "./world.ts";

const database = useDatabase();
// Commands go to a server in another process, so only the functions that read are used here.
const runs = useRuns(database.pool, (): ControlPlane => {
  throw new Error("There is no server in this process");
});

const script = fileURLToPath(new URL("server.ts", import.meta.url));
let server: ChildProcess | undefined;
const start = (
  world: World,
  options: {
    version?: string;
    approve?: string;
    pause?: string;
    stopGraceMs?: number;
    beforeReply?: (name: string) => void;
  } = {},
) => {
  const { version = "v1", approve = "", pause = "", stopGraceMs = "", beforeReply } = options;
  const args = [database.url, version, approve, pause, String(stopGraceMs)];
  server = spawn(process.execPath, [script, ...args], {
    stdio: ["ignore", "ignore", "inherit", "ipc"],
    serialization: "advanced",
  });
  serveWorld(server, world, beforeReply);
  return server;
};
const kill = async () => {
  if (!server || server.signalCode !== null || server.exitCode !== null) return;
  const gone = once(server, "exit");
  server.kill("SIGKILL");
  await gone;
};
afterEach(kill);

/** The control plane's own way to create a run needs a server, so this writes one directly. */
const create = async (runId: string) => {
  await database.pool.query(
    `insert into repo (id, owner, name, default_branch, check_command)
     values ($1, 'acme', $1, 'main', $2)`,
    [runId, `pnpm check ${runId}`],
  );
  await inTransaction(database.pool, (tx) =>
    recordRunEvent(tx, {
      ...{ runId, version: 1, type: "run.created", actor: { kind: "user", id: "erick" } },
      payload: {
        repoId: runId,
        inputs: [{ kind: "text", text: "Add CSV export" }],
        limits: DEFAULT_LIMITS,
      },
    }),
  );
};
/** With a brief that waits for approval. */
const draft = async (runId: string) => {
  await create(runId);
  await inTransaction(database.pool, async (tx) => {
    const briefVersion = await saveBrief(tx, runId, briefOf("Add CSV export"));
    await recordRunEvent(tx, {
      ...{ runId, version: 1, type: "run.brief_ready", actor: { kind: "system", id: "test" } },
      payload: { briefVersion },
    });
  });
};

/** What the run's agents wrote, each with its place among the events. */
const words = async (runId: string) =>
  (await readRunFeed(database.pool, runId, { seq: 0, part: 0 })).flatMap((item) =>
    "text" in item ? [[item.text.afterSeq, item.text.part, item.text.text]] : [],
  );

const attempts = () => [
  agent(
    { type: "text", text: "First line.\nI will ed" },
    { type: "text", text: "it a file." },
    { type: "action_started", actionId: "a", kind: "edit", summary: "Edit a file" },
    [100, { type: "action_finished", actionId: "a", outcome: "ok" }],
    [200, usage(1000)],
    [200, { type: "text", text: "Half of a l" }],
    [250, { type: "text", text: "ine.\nDone." }],
    [300, finished()],
  ),
  agent(usage(2000), finished()),
];

/** The log without what differs between two runs that went the same way. */
const story = async (runId: string) =>
  (await runs.events(runId)).map(({ type, attemptId, payload }) => ({
    type,
    attemptId,
    payload: JSON.parse(
      JSON.stringify(payload, (key, value: unknown) =>
        ["sandboxId", "durationMs", "workedMs", "commit", "number", "url"].includes(key)
          ? "any"
          : value,
      ).replaceAll(runId, "the-run"),
    ) as unknown,
  }));

it("continues from the last finished step, wherever the server was killed", async () => {
  const world = new World();
  const failsOnce = () => {
    let checks = 0;
    return () => (checks++ === 0 ? 1 : 0);
  };
  for (const runId of ["unbroken", "broken"]) {
    world.script(runId, { attempts: attempts(), speed: "normal", check: failsOnce() });
    await draft(runId);
  }
  start(world, { approve: "unbroken" });
  await runs.untilOpen("unbroken");
  await kill();

  // Each time, the call has had its effect, but the server dies before it hears so.
  const deaths = [
    "create",
    "load",
    "start",
    "next",
    "next",
    "save",
    "destroy",
    "exec",
    "output",
    "push",
    "open",
  ];
  const left = [...deaths];
  start(world, {
    approve: "broken",
    beforeReply: function die(name) {
      if (name !== left[0]) return;
      left.shift();
      const dying = server;
      dying?.once("exit", () => start(world, { beforeReply: die }));
      dying?.kill("SIGKILL");
    },
  });
  const hasEnded = async () => (await runs.status("broken")) === "pull_request_open";
  // This many restarts take a while on a busy machine.
  await runs.until("the broken run has ended", hasEnded, 90_000);

  expect(left).toEqual([]);
  expect(await story("broken")).toEqual(await story("unbroken"));
  const written = await words("unbroken");
  expect(written.map(([, , text]) => text).join("|")).toBe(
    "First line.\n|I will edit a file.|Half of a line.\n|Done.",
  );
  expect(await words("broken")).toEqual(written);
  expect(world.workOf("broken")).toHaveLength(2);
  expect(world.pullRequests.size).toBe(2);
}, 120_000);

it("pauses a run that began with other code, after ending its work", async () => {
  const world = new World();
  const transcript = { id: "transcript-1", mediaType: "application/jsonl" };
  const interrupted = agent(
    { type: "text", text: "Seen.\nHalf a l" },
    usage(1000),
    [1400, { type: "text", text: "ine.\nThen cut o" }],
    [1500, usage(700_000)],
    [3_600_000, { type: "finished", outcome: "completed", transcript }],
  );
  world.script("updated", { attempts: [interrupted, agent(finished())], speed: "normal" });
  world.script("finished", { attempts: [agent(finished())] });
  await draft("updated");
  await draft("finished");
  start(world, { approve: "finished" });
  await runs.untilOpen("finished");
  await kill();
  start(world, { approve: "updated" });
  await runs.untilEvent("updated", "spend.recorded");
  await kill();
  expect(await runs.status("updated")).toBe("running");
  // The agent goes on spending while no server is there to see it.
  await new Promise((resolve) => setTimeout(resolve, 2000));

  start(world, { version: "v2" });
  const why = await runs.whyPaused("updated");
  expect(why).toMatchObject({ reason: "internal_error", resumeTo: "running" });
  expect(why.explanation).toContain("different code");
  await expect(world.sandboxes.snapshot(world.sandboxOf("updated"))).rejects.toThrow("gone");
  // What it wrote is kept, up to the word it was in. What it spent is counted, and what it did is kept.
  expect((await words("updated")).map(([, , text]) => text)).toEqual([
    "Seen.\n",
    "Half a line.\n",
    "Then cut ",
  ]);
  expect((await runs.find("updated", "spend.recorded")).at(-1)?.payload.totalMicroUsd).toBe(
    700_000,
  );
  expect((await runs.find("updated", "attempt.finished"))[0]?.payload).toMatchObject({
    outcome: "failed",
    commit: expect.any(String) as string,
    transcript,
  });
  // A run whose work was done has nothing to recover.
  expect(await runs.status("finished")).toBe("pull_request_open");

  // Going back to the old code must not wake the workflow that was given up.
  await kill();
  const before = await runs.types("updated");
  start(world, { version: "v1" });
  await new Promise((resolve) => setTimeout(resolve, 3000));
  expect(await runs.types("updated")).toEqual(before);
}, 60_000);

it.each([
  ["agent", 1, "attempt-1"],
  ["check", 2, "check-1"],
])(
  "destroys the %s's sandbox when the server died while creating it",
  async (name, death, work) => {
    const world = new World();
    const runId = `orphan-${name}`;
    world.script(runId, { attempts: [agent(finished())] });
    await draft(runId);
    let created = 0;
    const dying = start(world, {
      approve: runId,
      beforeReply: (call) => {
        if (call === "create" && ++created === death) dying.kill("SIGKILL");
      },
    });
    await once(dying, "exit");

    start(world, { version: "v2" });
    expect(await runs.whyPaused(runId)).toMatchObject({ reason: "internal_error" });
    // The same key still finds the sandbox that the first server asked for.
    const sandbox = await world.sandboxes.create({
      ...SETUP.sandbox,
      network: paidBy(runId, "attempt-1"),
      idempotencyKey: `${runId}/${work}/sandbox`,
      maxMinutes: 1,
    });
    await expect(world.sandboxes.snapshot(sandbox)).rejects.toThrow("gone");
    // It counts towards the run's limit like any other.
    expect(await runs.find(runId, "sandbox.created")).toHaveLength(death);
  },
  60_000,
);

it("pauses work that passed its check but was not pushed, and says so", async () => {
  const world = new World();
  world.script("unpushed", { attempts: [agent(finished())] });
  world.script("older", { attempts: [agent(finished())] });
  await draft("unpushed");
  await draft("older");
  start(world, { approve: "older" });
  await runs.untilOpen("older");
  await kill();
  // As an older harness left it, whose work ended with the check.
  await database.pool.query("update run set status = 'checking' where id = 'older'");

  const dying = start(world, {
    approve: "unpushed",
    beforeReply: (call) => {
      if (call === "push") dying.kill("SIGKILL");
    },
  });
  await once(dying, "exit");
  start(world, { version: "v2" });
  for (const runId of ["unpushed", "older"]) {
    expect(await runs.whyPaused(runId)).toMatchObject({
      ...{ reason: "internal_error", resumeTo: "checking" },
      explanation: expect.stringContaining("Resume") as string,
    });
  }
}, 60_000);

it("applies a command that a restart with other code cut off, when it is sent again", async () => {
  const world = new World();
  world.script("cut-off", { attempts: [agent(finished())] });
  await draft("cut-off");
  const holder = await database.pool.connect();
  try {
    // The approval waits for this lock, so the server dies before it can commit.
    await holder.query("begin");
    await holder.query("select 1 from run where id = 'cut-off' for update");
    start(world, { approve: "cut-off" });
    await runs.until("the approval is waiting", async () => {
      const { rows } = await database.pool.query(
        `select 1 from pg_stat_activity
         where datname = current_database() and wait_event_type = 'Lock' and query like '%from run%'`,
      );
      return rows.length > 0;
    });
    await kill();
  } finally {
    await holder.query("rollback");
    holder.release();
  }
  expect(await runs.status("cut-off")).toBe("awaiting_approval");

  start(world, { version: "v2", approve: "cut-off" });
  await runs.untilOpen("cut-off");
  expect(await runs.find("cut-off", "run.approved")).toHaveLength(1);
}, 60_000);

it("counts and keeps the work of an agent that the server died while starting", async () => {
  const world = new World();
  world.script("just-started", {
    attempts: [agent(usage(1000), [500, usage(600_000)], [3_600_000, finished()])],
    speed: "normal",
  });
  await draft("just-started");
  const dying = start(world, {
    approve: "just-started",
    beforeReply: (call) => {
      if (call === "start") dying.kill("SIGKILL");
    },
  });
  await once(dying, "exit");
  await new Promise((resolve) => setTimeout(resolve, 1000));

  start(world, { version: "v2" });
  await runs.whyPaused("just-started");
  expect((await runs.find("just-started", "spend.recorded")).at(-1)?.payload.totalMicroUsd).toBe(
    600_000,
  );
  const [ended] = await runs.find("just-started", "attempt.finished");
  expect(ended?.payload.commit).toBeDefined();
  expect(world.workOf("just-started")).toHaveLength(1);
}, 60_000);

it("does not keep the transcript of an attempt whose edits recovery could not save", async () => {
  const world = new World();
  const transcript = { id: "transcript-1", mediaType: "application/jsonl" };
  world.script("unsaved", {
    attempts: [
      agent(usage(1000), [3_600_000, { type: "finished", outcome: "completed", transcript }]),
    ],
    speed: "normal",
    losesFirstSave: true,
  });
  await draft("unsaved");
  start(world, { approve: "unsaved" });
  await runs.untilEvent("unsaved", "spend.recorded");
  await kill();

  start(world, { version: "v2" });
  await runs.whyPaused("unsaved");
  const [ended] = await runs.find("unsaved", "attempt.finished");
  expect(ended?.payload.commit).toBeUndefined();
  expect(ended?.payload.transcript).toBeUndefined();
}, 60_000);

it("recovers a run once, even if the server restarts during its recovery", async () => {
  const world = new World();
  world.script("twice", { attempts: [agent(finished())] });
  await draft("twice");
  const dieAt = (options: Parameters<typeof start>[1]) => {
    const dying = start(world, {
      ...options,
      beforeReply: (call) => {
        if (call === "create") dying.kill("SIGKILL");
      },
    });
    return once(dying, "exit");
  };
  await dieAt({ approve: "twice" });
  await dieAt({ version: "v2" });

  start(world, { version: "v2" });
  await runs.whyPaused("twice");
  // Anything that is still recovering it would show up by now.
  await new Promise((resolve) => setTimeout(resolve, 2000));
  const types = await runs.types("twice");
  for (const type of ["sandbox.created", "sandbox.ended", "attempt.finished", "run.paused"]) {
    expect(types.filter((each) => each === type)).toHaveLength(1);
  }
}, 60_000);

it("saves the work once when a person pauses a run that is being recovered", async () => {
  const world = new World();
  world.script("paused-too", {
    attempts: [agent(usage(1000), [3_600_000, finished()])],
    speed: "normal",
  });
  await draft("paused-too");
  start(world, { approve: "paused-too" });
  await runs.untilEvent("paused-too", "spend.recorded");
  await kill();

  let saves = 0;
  start(world, {
    version: "v2",
    pause: "paused-too",
    beforeReply: (call) => {
      if (call === "save") saves++;
    },
  });
  await runs.whyPaused("paused-too");
  await new Promise((resolve) => setTimeout(resolve, 2000));
  expect(saves).toBe(1);
  const ended = await runs.find("paused-too", "attempt.finished");
  expect(ended).toHaveLength(1);
  expect(ended[0]?.payload.commit).toBeDefined();
}, 60_000);

it("does not save code from a sandbox in which no agent had started", async () => {
  const world = new World();
  world.script("half-loaded", { attempts: [agent(finished())] });
  await draft("half-loaded");
  const dying = start(world, {
    approve: "half-loaded",
    beforeReply: (call) => {
      if (call === "load") dying.kill("SIGKILL");
    },
  });
  await once(dying, "exit");

  start(world, { version: "v2" });
  await runs.whyPaused("half-loaded");
  const [ended] = await runs.find("half-loaded", "attempt.finished");
  expect(ended?.payload.commit).toBeUndefined();
}, 60_000);

it.each([
  ["the same", "v1"],
  ["different", "v2"],
])(
  "does not count the time without a server, which returns with %s code",
  async (_, version) => {
    const world = new World();
    const runId = `outage-${version}`;
    world.script(runId, { attempts: [agent(usage(1000), [1000, finished()])], speed: "normal" });
    await draft(runId);
    start(world, { approve: runId });
    await runs.untilEvent(runId, "spend.recorded");
    await kill();
    // As if the server had been gone for two hours. Events cannot be changed, even by a test.
    await database.pool.query("alter table event disable trigger all");
    await database.pool.query("update event set at = at - interval '2 hours' where run_id = $1", [
      runId,
    ]);
    await database.pool.query("alter table event enable trigger all");
    await database.pool.query(
      "update attempt set started_at = started_at - interval '2 hours' where run_id = $1",
      [runId],
    );
    await new Promise((resolve) => setTimeout(resolve, 1000));

    start(world, { version });
    if (version === "v1") await runs.untilOpen(runId);
    else await runs.whyPaused(runId);
    expect((await readRunBudget(database.pool, runId)).workedMs).toBeLessThan(60_000);
  },
  60_000,
);

it("does not repeat a message that an agent confirmed while no server was there", async () => {
  const world = new World();
  world.script("confirmed", {
    attempts: [agent(usage(1000), [3_600_000, finished()])],
    speed: "normal",
  });
  await draft("confirmed");
  const dying = start(world, {
    approve: "confirmed",
    beforeReply: (call) => {
      if (call === "steer") dying.kill("SIGKILL");
    },
  });
  await runs.untilEvent("confirmed", "spend.recorded");
  await inTransaction(database.pool, (tx) =>
    recordRunEvent(tx, {
      type: "steer.sent",
      version: 1,
      runId: "confirmed",
      actor: { kind: "user", id: "erick" },
      payload: { messageId: "message-1", text: "Use tabs" },
    }),
  );
  await once(dying, "exit");

  start(world, { version: "v2" });
  await runs.whyPaused("confirmed");
  expect(await runs.find("confirmed", "steer.delivered")).toHaveLength(1);
}, 60_000);

it("asks the question of an agent that finished while no server was there", async () => {
  const world = new World();
  const question = "Which columns?";
  world.script("asked", {
    attempts: [agent(usage(1000), [600, { type: "finished", outcome: "needs_input", question }])],
    speed: "normal",
  });
  await draft("asked");
  start(world, { approve: "asked" });
  await runs.untilEvent("asked", "spend.recorded");
  await kill();
  await new Promise((resolve) => setTimeout(resolve, 1000));

  start(world, { version: "v2" });
  expect(await runs.whyPaused("asked")).toMatchObject({
    ...{ reason: "question", explanation: question },
  });
  const [ended] = await runs.find("asked", "attempt.finished");
  expect(ended?.payload).toMatchObject({ outcome: "needs_input", question });
}, 60_000);

it("does not count time without a server as work, also if the agent went on after it", async () => {
  const world = new World();
  world.script("outage", {
    attempts: [agent(usage(1000), [4000, usage(2000)], [3_600_000, finished()])],
    speed: "normal",
  });
  await draft("outage");
  start(world, { approve: "outage" });
  await runs.untilEvent("outage", "spend.recorded");
  await kill();
  await new Promise((resolve) => setTimeout(resolve, 3500));
  start(world);
  await runs.untilEvent("outage", "spend.recorded", 2);
  await kill();

  start(world, { version: "v2" });
  await runs.whyPaused("outage");
  const [ended] = await runs.find("outage", "attempt.finished");
  expect(ended?.payload.workedMs).toBeLessThan(2500);
}, 60_000);

it("keeps the work of an agent that recovery could not look up at first", async () => {
  const world = new World();
  world.script("unfound", {
    attempts: [agent(usage(1000), [500, usage(600_000)], [3_600_000, finished()])],
    speed: "normal",
    brokenFinds: 8,
  });
  await draft("unfound");
  start(world, { approve: "unfound" });
  await runs.untilEvent("unfound", "spend.recorded");
  await kill();
  await new Promise((resolve) => setTimeout(resolve, 1000));

  start(world, { version: "v2" });
  await runs.whyPaused("unfound");
  const [ended] = await runs.find("unfound", "attempt.finished");
  expect(ended?.payload.commit).toBeDefined();
  expect((await readRunBudget(database.pool, "unfound")).spentMicroUsd).toBe(600_000);
}, 60_000);

it("counts what an agent spent if the server restarts while stopping it", async () => {
  const world = new World();
  world.ignoresStop = true;
  const transcript = { id: "transcript-1", mediaType: "application/jsonl" };
  world.script("stopping", {
    attempts: [
      agent(
        usage(1000),
        [1500, usage(400_000)],
        [1600, { type: "finished", outcome: "completed", transcript }],
      ),
    ],
    speed: "normal",
  });
  await draft("stopping");
  // A third of this is for reading what is left, and a busy computer needs more than the usual time.
  const stopGraceMs = 1500;
  const dying = start(world, {
    stopGraceMs,
    approve: "stopping",
    beforeReply: (call) => {
      if (call === "stop") dying.kill("SIGKILL");
    },
  });
  await runs.untilEvent("stopping", "spend.recorded");
  await inTransaction(database.pool, (tx) =>
    recordRunEvent(tx, {
      type: "run.pause_requested",
      version: 1,
      runId: "stopping",
      actor: { kind: "user", id: "erick" },
      payload: {},
    }),
  );
  await once(dying, "exit");
  // Longer than an agent gets to stop.
  await new Promise((resolve) => setTimeout(resolve, stopGraceMs + 500));

  start(world, { stopGraceMs });
  await runs.whyPaused("stopping");
  expect((await readRunBudget(database.pool, "stopping")).spentMicroUsd).toBe(400_000);
  const [ended] = await runs.find("stopping", "attempt.finished");
  expect(ended?.payload).toMatchObject({ outcome: "completed", transcript });
}, 60_000);

it("keeps what an agent wrote while no server was there, even if it cannot be read to its end", async () => {
  const world = new World();
  world.script("unread", {
    attempts: [
      agent(
        { type: "text", text: "First line.\nA sec" },
        { type: "text", text: "ond line.\nA thi" },
        [3_600_000, finished()],
      ),
    ],
    speed: "normal",
    alwaysBreaksAfter: 2,
  });
  await draft("unread");
  const dying = start(world, {
    approve: "unread",
    beforeReply: (call) => {
      if (call === "start") dying.kill("SIGKILL");
    },
  });
  await once(dying, "exit");

  start(world, { version: "v2" });
  await runs.whyPaused("unread");
  expect((await words("unread")).map(([, , text]) => text)).toEqual([
    "First line.\n",
    "A second line.\n",
    "A ",
  ]);
}, 60_000);

it("reads what an agent left again when the connection drops, and keeps all of it", async () => {
  const world = new World();
  world.script("dropped", {
    attempts: [
      agent(
        usage(1000),
        { type: "text", text: "First line.\nA sec" },
        { type: "text", text: "ond line.\n" },
        usage(600_000),
        [3_600_000, finished()],
      ),
    ],
    speed: "normal",
    breaksAfter: 2,
  });
  await draft("dropped");
  const dying = start(world, {
    approve: "dropped",
    beforeReply: (call) => {
      if (call === "start") dying.kill("SIGKILL");
    },
  });
  await once(dying, "exit");

  start(world, { version: "v2" });
  await runs.whyPaused("dropped");
  expect((await words("dropped")).map(([, , text]) => text)).toEqual([
    "First line.\n",
    "A second line.\n",
  ]);
  expect((await readRunBudget(database.pool, "dropped")).spentMicroUsd).toBe(600_000);
}, 60_000);

it("keeps what one connection to an agent gave when the next stays silent", async () => {
  const world = new World();
  world.script("silent", {
    attempts: [
      agent({ type: "text", text: "First line.\nA sec" }, usage(600_000), [3_600_000, finished()]),
    ],
    speed: "normal",
    breaksAfter: 2,
    isSilentAfterBreak: true,
  });
  await draft("silent");
  const dying = start(world, {
    approve: "silent",
    beforeReply: (call) => {
      if (call === "start") dying.kill("SIGKILL");
    },
  });
  await once(dying, "exit");

  start(world, { version: "v2" });
  await runs.whyPaused("silent");
  expect((await words("silent")).map(([, , text]) => text)).toEqual(["First line.\n", "A "]);
  expect((await readRunBudget(database.pool, "silent")).spentMicroUsd).toBe(600_000);
}, 60_000);

it("starts drafting for a run that was created just before the server died", async () => {
  const world = new World();
  await create("undrafted");
  start(world);
  await runs.untilStatus("undrafted", "awaiting_approval");
  expect(world.drafted.get("Add CSV export")).toBe(1);
}, 60_000);

it.each([
  ["the same code", "v1"],
  ["other code", "v2"],
])(
  "keeps a run whose draft was under way when the server died, and its cost, with %s",
  async (_, version) => {
    const world = new World();
    const runId = `mid-draft-${version}`;
    await create(runId);
    world.scriptDraft("Add CSV export", { maxMicroUsd: 17_000 });
    const dying = start(world, {
      beforeReply: (call) => {
        if (call === "draft") dying.kill("SIGKILL");
      },
    });
    await once(dying, "exit");

    start(world, { version });
    expect(await runs.whyPaused(runId)).toMatchObject({
      ...{ reason: "internal_error", resumeTo: "drafting" },
    });
    // Nobody knows what the request cost. Sending it again by itself could cost as much again.
    expect(world.drafted.get("Add CSV export")).toBe(1);
    const budget = await readRunBudget(database.pool, runId);
    expect(budget.spentMicroUsd + budget.heldMicroUsd).toBe(17_000);
    const log = await runs.events(runId);
    expect(log.filter(({ type }) => type.startsWith("sandbox."))).toEqual([]);
  },
  60_000,
);

it("goes on drafting when the server died before the request was sent", async () => {
  const world = new World();
  await create("uncounted");
  const dying = start(world, {
    beforeReply: (call) => {
      if (call === "prepare") dying.kill("SIGKILL");
    },
  });
  await once(dying, "exit");
  expect(world.drafted.size).toBe(0);
  // Nothing was sent, so it goes on by itself.
  start(world);
  await runs.untilStatus("uncounted", "awaiting_approval");
  expect(world.drafted.get("Add CSV export")).toBe(1);
}, 60_000);
