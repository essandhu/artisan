import { describe, expect, it } from "vitest";

import { newRunEventSchema, runEventSchema } from "@artisan/core";

import { examples } from "./examples.ts";

const all = Object.values(examples);
const accepts = (event: unknown) => newRunEventSchema.safeParse(event).success;

/** The example with some of its payload replaced. */
const withPayload = (type: keyof typeof examples, change: object) => ({
  ...examples[type],
  payload: { ...examples[type].payload, ...change },
});

const userOnly = [
  "run.created",
  "run.approved",
  "run.resumed",
  "run.stopped",
  "run.pause_requested",
  "run.stop_requested",
  "run.limits_changed",
  "brief.edited",
  "steer.sent",
];
const agentOnly = ["agent.action_started", "agent.action_finished"];
const allowedActors = (type: string) => {
  if (userOnly.includes(type)) return ["user"];
  if (agentOnly.includes(type)) return ["agent"];
  return type === "run.paused" ? ["user", "system"] : ["system"];
};

describe("a message", () => {
  const element = { tag: "button", page: "/orders", file: "src/app.tsx", line: 3 };
  const about = (change: object) => ({
    ...withPayload("steer.sent", { element: { ...element, ...change } }),
    version: 2,
  });

  it("says what it is about from version 2", () => {
    expect(newRunEventSchema.parse(about({}))).toEqual(about({}));
    expect(accepts(withPayload("steer.sent", { element }))).toBe(false);
    expect(accepts({ ...examples["steer.sent"], version: 2 })).toBe(false);
    expect(accepts({ ...examples["run.stopped"], version: 2 })).toBe(false);
  });

  it("names no file outside the repo, and holds no long text from the page", () => {
    for (const file of ["/etc/passwd", "../other/app.ts", "a".repeat(501)]) {
      expect(accepts(about({ file })), file).toBe(false);
    }
    expect(accepts(about({ text: "a".repeat(201) }))).toBe(false);
    expect(accepts(about({ note: "x" }))).toBe(false);
  });
});

describe("every event type", () => {
  it("has 30 types", () => {
    expect(all).toHaveLength(30);
  });

  describe.each(all)("$type", (event) => {
    it("accepts a valid event unchanged", () => {
      expect(newRunEventSchema.parse(event)).toEqual(event);
    });

    it("rejects a missing or empty required field", () => {
      for (const field of ["runId", "type", "version", "actor", "payload"]) {
        expect(accepts({ ...event, [field]: undefined }), field).toBe(false);
      }
      expect(accepts({ ...event, runId: "" })).toBe(false);
    });

    it("rejects unknown fields", () => {
      expect(accepts({ ...event, extra: 1 })).toBe(false);
      expect(accepts({ ...event, payload: { ...event.payload, extra: 1 } })).toBe(false);
    });

    it("rejects payload fields of the wrong type", () => {
      expect(accepts({ ...event, payload: "wrong" })).toBe(false);
      for (const field of Object.keys(event.payload)) {
        const payload = { ...event.payload, [field]: Symbol("wrong") };
        expect(accepts({ ...event, payload }), field).toBe(false);
      }
    });

    it("rejects an unknown version", () => {
      expect(accepts({ ...event, version: 2 })).toBe(false);
    });

    it("accepts only the right kinds of actor", () => {
      const accepted = ["user", "agent", "system"].filter((kind) =>
        accepts({ ...event, actor: { kind, id: "someone" } }),
      );
      expect(accepted.sort()).toEqual(allowedActors(event.type).sort());
    });
  });

  it("rejects an unknown type", () => {
    expect(accepts({ ...examples["run.stopped"], type: "run.exploded" })).toBe(false);
  });
});

describe("a stored event", () => {
  const stored = { ...examples["run.stopped"], seq: 1, at: "2026-12-30T23:43:20.000Z" };

  it("adds a sequence number and a time", () => {
    expect(runEventSchema.parse(stored)).toEqual(stored);
  });

  it.each([
    { seq: 0 },
    { seq: 1.5 },
    { seq: undefined },
    { at: "yesterday" },
    { at: undefined },
    { extra: 1 },
    { type: "run.exploded" },
  ])("rejects %j", (change) => {
    expect(runEventSchema.safeParse({ ...stored, ...change }).success).toBe(false);
  });

  it("cannot be passed off as a new event", () => {
    expect(accepts(stored)).toBe(false);
  });
});

describe("payload rules", () => {
  it.each(["/etc/passwd", "../secret", "src/../../secret", "src//a.ts", "./a.ts", "", "a\0b"])(
    "rejects the path %j",
    (path) => {
      expect(accepts(withPayload("file.changed", { path }))).toBe(false);
    },
  );

  it("accepts dots inside a file name", () => {
    expect(accepts(withPayload("file.changed", { path: ".github/a..b.yml" }))).toBe(true);
  });

  it("rejects oversized text and text Postgres cannot store", () => {
    expect(accepts(withPayload("steer.sent", { text: "a".repeat(20_001) }))).toBe(false);
    expect(accepts(withPayload("agent.action_started", { summary: "a".repeat(501) }))).toBe(false);
    expect(accepts(withPayload("steer.sent", { text: "a\0b" }))).toBe(false);
    expect(accepts(withPayload("steer.sent", { text: "half an emoji \ud83d" }))).toBe(false);
    expect(accepts(withPayload("steer.sent", { text: "a whole emoji 😀" }))).toBe(true);
  });

  it("counts money in whole millionths of a dollar", () => {
    expect(accepts(withPayload("spend.recorded", { totalMicroUsd: 0.5 }))).toBe(false);
    expect(accepts(withPayload("spend.recorded", { totalMicroUsd: -1 }))).toBe(false);
  });

  it("passes a check exactly when its command exits with 0", () => {
    const check = (result: string, exitCode: number | null) =>
      accepts(withPayload("check.finished", { result, exitCode }));
    expect(check("passed", 0)).toBe(true);
    expect(check("passed", 1)).toBe(false);
    expect(check("passed", null)).toBe(false);
    expect(check("failed", 0)).toBe(false);
    expect(check("failed", null)).toBe(true);
    expect(check("could_not_run", null)).toBe(true);
  });

  it("requires a question exactly when an attempt needs input", () => {
    const finished = (payload: object) => accepts({ ...examples["attempt.finished"], payload });
    expect(finished({ outcome: "needs_input", question: "Which format?" })).toBe(true);
    expect(finished({ outcome: "needs_input" })).toBe(false);
    expect(finished({ outcome: "completed", question: "Which format?" })).toBe(false);
  });

  it("requires a reason exactly when an attempt failed", () => {
    const finished = (payload: object) => accepts({ ...examples["attempt.finished"], payload });
    const failure = { code: "model_unavailable", message: "The model API returned 529 five times" };
    expect(finished({ outcome: "failed", failure })).toBe(true);
    expect(finished({ outcome: "failed" })).toBe(false);
    expect(finished({ outcome: "interrupted", failure })).toBe(false);
    expect(finished({ outcome: "failed", failure: { ...failure, code: "bad_luck" } })).toBe(false);
    expect(finished({ outcome: "failed", failure: { code: "other" } })).toBe(false);
    expect(finished({ outcome: "failed", failure: { ...failure, message: "" } })).toBe(false);
    expect(finished({ outcome: "failed", failure: { ...failure, extra: 1 } })).toBe(false);
  });

  it("requires a brief edit to raise the version", () => {
    expect(accepts(withPayload("brief.edited", { version: 1, replaces: 1 }))).toBe(false);
  });

  it("requires a full commit hash and an https pull request link", () => {
    expect(accepts(withPayload("branch.pushed", { commit: "main" }))).toBe(false);
    expect(accepts(withPayload("run.pull_request_opened", { url: "javascript:alert(1)" }))).toBe(
      false,
    );
  });

  it.each(["\0", "\ud83d"])("rejects a pull request link Postgres cannot store: %j", (end) => {
    const url = `https://github.com/acme/app/pull/7#${end}`;
    expect(accepts(withPayload("run.pull_request_opened", { url }))).toBe(false);
  });

  it("requires the attempt on events that belong to one", () => {
    const { attemptId, ...event } = examples["spend.recorded"];
    expect(attemptId).toBeDefined();
    expect(accepts(event)).toBe(false);
  });

  it("rejects a run with no input", () => {
    expect(accepts(withPayload("run.created", { inputs: [] }))).toBe(false);
  });
});
