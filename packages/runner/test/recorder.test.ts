import type { AgentEvent, AgentWork } from "@artisan/core";
import {
  FakeAgentRunner,
  findPrivate,
  RecordingRunner,
  recordings,
  type Recording,
} from "@artisan/runner";
import { expect, it } from "vitest";

import { everySecret } from "../../core/test/secrets.ts";

const { run, attempts } = recordings.fails;
const sandbox = { provider: "fake", id: "s" };
const workOf = (key: string): AgentWork => ({
  ...{ idempotencyKey: key, role: "implementer", model: "fake", instructions: "" },
  ...{ acceptanceCriteria: [], references: [], editablePaths: [] },
  limits: { microUsd: 1_000_000_000, minutes: 1000 },
});

it("records each agent once, with the spending that the harness measured", async () => {
  const runner = new RecordingRunner(new FakeAgentRunner(attempts, { speed: "full" }));
  const heard = new Map<string, AgentEvent[]>();
  for (const { attemptId, role } of attempts) {
    const ref = await runner.start(
      { ...workOf(`${run[0]?.runId ?? ""}/${attemptId}`), role },
      sandbox,
    );
    const events: AgentEvent[] = [];
    for await (const event of runner.events(ref, 0)) events.push(event);
    // Read again after a lost connection.
    const again: AgentEvent[] = [];
    for await (const event of runner.events(ref, 1)) again.push(event);
    expect(again).toEqual(events.slice(1));
    heard.set(attemptId, events);
  }
  const started = Date.now() - 1000;
  const measured = run.map((event) => ({
    ...event,
    at: new Date(started).toISOString(),
    ...(event.type === "spend.recorded" && { payload: { ...event.payload, totalMicroUsd: 7 } }),
  })) as typeof run;
  const made = runner.recordingOf("Trial", measured);

  if (!made) throw new Error("There is no recording");
  expect(made.attempts.map(({ attemptId }) => attemptId)).toEqual([...heard.keys()]);
  for (const { attemptId, timeline } of made.attempts) {
    const own = heard.get(attemptId) ?? [];
    const text = (events: AgentEvent[]) =>
      events.map((event) => (event.type === "text" ? event.text : "")).join("");
    const events = timeline.map(({ event }) => event);
    expect(text(events)).toBe(text(own));
    const others = (from: AgentEvent[]) =>
      from.flatMap((event) => (/text|usage/.test(event.type) ? [] : [{ ...event, seq: 0 }]));
    expect(others(events)).toEqual(others(own));
    for (const event of events) if (event.type === "usage") expect(event.totalMicroUsd).toBe(7);
    expect(timeline.every(({ atMs }) => atMs < 30_000)).toBe(true);
  }
});

it("keeps apart the agents of two runs, whose attempts have the same ids", async () => {
  const first = attempts.find(({ role }) => role === "implementer");
  if (!first) throw new Error("There is no attempt");
  const finished = { type: "finished", seq: 2, outcome: "completed" } as const;
  const saying = (text: string) => ({
    ...first,
    timeline: [
      { atMs: 0, event: { type: "text" as const, seq: 1, text } },
      { atMs: 1, event: finished },
    ],
  });
  const both = [saying("one"), saying("two")];
  const runner = new RecordingRunner(new FakeAgentRunner(both, { speed: "full" }));
  for (const runId of ["run-1", "run-2"]) {
    const ref = await runner.start(workOf(`${runId}/${first.attemptId}`), sandbox);
    for await (const event of runner.events(ref, 0)) expect(event).toBeDefined();
  }
  const said = ["run-1", "run-2"].map((runId) => {
    const log = run.map((event) => ({ ...event, runId })) as typeof run;
    return runner
      .recordingOf("Trial", log)
      ?.attempts.flatMap(({ timeline }) => timeline)
      .flatMap(({ event }) => (event.type === "text" ? [event.text] : []));
  });
  expect(said).toEqual([["one"], ["two"]]);
});

it("finds private content, also where the pieces of a text meet", () => {
  expect(findPrivate(recordings.fails, ["nobody"])).toEqual([]);
  const [first] = attempts;
  if (!first) throw new Error("There is no attempt");
  const pieces = (...texts: string[]): Recording => ({
    ...recordings.fails,
    attempts: [
      {
        ...first,
        timeline: texts.map((text, i) => ({
          atMs: i,
          event: { type: "text", seq: i + 1, text },
        })),
      },
    ],
  });
  expect(findPrivate(pieces("in /home/da", "na/x, by da", "na@corp.io"), ["Dana"])).toEqual([
    "the address dana@corp.io",
    "Dana",
  ]);
  const [secret] = everySecret.split("\n");
  const cut = pieces((secret ?? "").slice(0, 20), (secret ?? "").slice(20));
  expect(findPrivate(cut, [])).toEqual(["a secret, which is not shown here"]);
  // These events can come while the agent is in the middle of a word.
  const usage: AgentEvent = {
    ...{ type: "usage", seq: 3, totalMicroUsd: 1 },
    tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
  };
  for (const [recording, name] of [
    [cut, "a secret, which is not shown here"],
    [pieces("by da", "na/x"), "dana"],
  ] as const) {
    recording.attempts[0]?.timeline.splice(1, 0, { atMs: 0, event: usage });
    expect(findPrivate(recording, ["dana"])).toEqual([name]);
  }
  expect(findPrivate(pieces("noreply@anthropic.com, a@example.com"), [])).toEqual([]);
});
