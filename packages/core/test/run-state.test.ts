import { describe, expect, it } from "vitest";

import {
  agentRoleSchema,
  applyRunEvent,
  IllegalRunEventError,
  type AgentRole,
  type NewRunEvent,
  type RunState,
} from "@artisan/core";

import { examples } from "./examples.ts";

const active = (status: "drafting" | "running" | "checking"): RunState => ({
  status,
  requested: null,
});
const states: Record<string, RunState | null> = {
  new: null,
  drafting: active("drafting"),
  awaiting_approval: { status: "awaiting_approval" },
  running: active("running"),
  checking: active("checking"),
  paused: { status: "paused", resumeTo: "running" },
  stopped: { status: "stopped" },
  pull_request_open: { status: "pull_request_open" },
};

/** Every allowed move, copied from the table in the design. */
const moves: Record<string, Partial<Record<NewRunEvent["type"], string>>> = {
  new: { "run.created": "drafting" },
  drafting: {
    "run.brief_ready": "awaiting_approval",
    "run.paused": "paused",
    "run.stopped": "stopped",
  },
  awaiting_approval: { "run.approved": "running", "run.stopped": "stopped" },
  running: { "run.checks_started": "checking", "run.paused": "paused", "run.stopped": "stopped" },
  checking: {
    "run.sent_back": "running",
    "run.pull_request_opened": "pull_request_open",
    "run.paused": "paused",
    "run.stopped": "stopped",
  },
  paused: { "run.resumed": "running", "run.stopped": "stopped" },
  stopped: {},
  pull_request_open: {},
};
const movers = [
  "run.created",
  "run.brief_ready",
  "run.approved",
  "run.checks_started",
  "run.sent_back",
  "run.paused",
  "run.resumed",
  "run.stopped",
  "run.pull_request_opened",
] as const;

const pausedEvent = (resumeTo: "drafting" | "running" | "checking"): NewRunEvent => ({
  ...examples["run.paused"],
  payload: { ...examples["run.paused"].payload, resumeTo },
});
const resumedEvent = (to: "drafting" | "running" | "checking"): NewRunEvent => ({
  ...examples["run.resumed"],
  payload: { to },
});
const attemptBy = (role: AgentRole): NewRunEvent => ({
  ...examples["attempt.started"],
  payload: { ...examples["attempt.started"].payload, role },
});
/** The shared example, changed where drafting needs a different one. */
const eventFor = (from: string, type: NewRunEvent["type"]): NewRunEvent => {
  if (from === "drafting" && type === "run.paused") return pausedEvent("drafting");
  if (from === "drafting" && type === "attempt.started") return attemptBy("brief-writer");
  return examples[type];
};

/** Names of the states in which the event is accepted. */
const acceptedIn = (type: NewRunEvent["type"]) =>
  Object.keys(states).filter((name) => {
    try {
      applyRunEvent(states[name] ?? null, eventFor(name, type));
      return true;
    } catch (error) {
      if (error instanceof IllegalRunEventError) return false;
      throw error;
    }
  });

describe("moves between states", () => {
  const pairs = Object.keys(states).flatMap((from) =>
    movers.map((type) => ({ from, type, to: moves[from]?.[type] })),
  );

  it.each(pairs)("$from + $type -> $to", ({ from, type, to }) => {
    const apply = () => applyRunEvent(states[from] ?? null, eventFor(from, type));
    if (to === undefined) expect(apply).toThrow(IllegalRunEventError);
    else expect(apply().status).toBe(to);
  });
});

describe("resuming", () => {
  const phases = ["drafting", "running", "checking"] as const;

  it("can pause only into a state the run may resume to", () => {
    const allowed = phases.flatMap((from) =>
      phases
        .filter((to) => {
          try {
            applyRunEvent(active(from), pausedEvent(to));
            return true;
          } catch {
            return false;
          }
        })
        .map((to) => `${from}>${to}`),
    );
    expect(allowed).toEqual([
      "drafting>drafting",
      "running>running",
      "checking>running",
      "checking>checking",
    ]);
  });

  it.each(phases)("returns to %s", (resumeTo) => {
    const paused: RunState = { status: "paused", resumeTo };
    expect(applyRunEvent(paused, resumedEvent(resumeTo))).toEqual(active(resumeTo));
  });

  it("lets a run paused while checking go back to running", () => {
    const paused: RunState = { status: "paused", resumeTo: "checking" };
    expect(applyRunEvent(paused, resumedEvent("running"))).toEqual(active("running"));
  });

  it.each([
    ["drafting", "running"],
    ["running", "checking"],
    ["running", "drafting"],
  ] as const)("does not turn a pause in %s into %s", (resumeTo, to) => {
    expect(() => applyRunEvent({ status: "paused", resumeTo }, resumedEvent(to))).toThrow(
      IllegalRunEventError,
    );
  });
});

describe("pause and stop requests", () => {
  const phases = ["drafting", "running", "checking"] as const;
  const request = (
    status: (typeof phases)[number],
    requested: "pause" | "stop",
  ): RunState & { status: typeof status } => ({ status, requested });

  it("are accepted only while work is under way", () => {
    expect(acceptedIn("run.pause_requested")).toEqual(phases);
    expect(acceptedIn("run.stop_requested")).toEqual(phases);
  });

  it("are recorded without moving the run", () => {
    expect(applyRunEvent(active("running"), examples["run.pause_requested"])).toEqual(
      request("running", "pause"),
    );
  });

  it("let a stop replace a pause, but not the reverse", () => {
    expect(applyRunEvent(request("running", "pause"), examples["run.stop_requested"])).toEqual(
      request("running", "stop"),
    );
    expect(() =>
      applyRunEvent(request("running", "stop"), examples["run.pause_requested"]),
    ).toThrow(IllegalRunEventError);
  });

  it.each(["pause", "stop"] as const)("block new work after a %s request", (requested) => {
    const blocked = [
      ["drafting", "attempt.started"],
      ["running", "attempt.started"],
      ["running", "run.checks_started"],
      ["checking", "check.started"],
      ["checking", "run.sent_back"],
    ] as const;
    for (const [status, type] of blocked) {
      const event = eventFor(status, type);
      expect(() => applyRunEvent(active(status), event), type).not.toThrow();
      expect(() => applyRunEvent(request(status, requested), event), type).toThrow(
        IllegalRunEventError,
      );
    }
  });

  it("drop a pause, but not a stop, when the draft finishes first", () => {
    expect(applyRunEvent(request("drafting", "pause"), examples["run.brief_ready"])).toEqual({
      status: "awaiting_approval",
    });
    expect(() => applyRunEvent(request("drafting", "stop"), examples["run.brief_ready"])).toThrow(
      IllegalRunEventError,
    );
  });

  it("do not let a stop end as a pause", () => {
    expect(() => applyRunEvent(request("running", "stop"), pausedEvent("running"))).toThrow(
      IllegalRunEventError,
    );
  });

  it.each(["pause", "stop"] as const)("let a pull request finish opening after a %s", (kind) => {
    expect(applyRunEvent(request("checking", kind), examples["run.pull_request_opened"])).toEqual({
      status: "pull_request_open",
    });
  });

  it("are cleared once the run resumes", () => {
    const paused = applyRunEvent(request("running", "pause"), pausedEvent("running"));
    expect(applyRunEvent(paused, resumedEvent("running"))).toEqual(active("running"));
  });
});

describe("events that do not move the run", () => {
  it("are accepted only where they make sense", () => {
    expect(acceptedIn("brief.edited")).toEqual(["awaiting_approval"]);
    expect(acceptedIn("steer.sent")).toEqual(["running", "paused"]);
    expect(acceptedIn("attempt.started")).toEqual(["drafting", "running"]);
    expect(acceptedIn("check.started")).toEqual(["checking"]);
    expect(acceptedIn("run.limits_changed")).toEqual([
      "drafting",
      "awaiting_approval",
      "running",
      "checking",
      "paused",
    ]);
  });

  it("let only the brief writer start before the brief is approved", () => {
    const allowed = agentRoleSchema.options.filter((role) => {
      try {
        applyRunEvent(active("drafting"), attemptBy(role));
        return true;
      } catch (error) {
        if (error instanceof IllegalRunEventError) return false;
        throw error;
      }
    });
    expect(allowed).toEqual(["brief-writer"]);
  });

  it("still record cleanup and cost after a run has ended", () => {
    for (const type of ["sandbox.ended", "attempt.finished", "spend.recorded"] as const) {
      expect(applyRunEvent({ status: "stopped" }, examples[type])).toEqual({ status: "stopped" });
    }
  });

  it("are rejected before the run exists", () => {
    expect(() => applyRunEvent(null, examples["sandbox.created"])).toThrow(IllegalRunEventError);
  });
});
