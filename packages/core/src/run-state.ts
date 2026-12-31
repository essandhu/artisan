import type { ActiveStatus, NewRunEvent, RunEventType } from "./events.ts";

export type RunState =
  | {
      status: ActiveStatus;
      /** Set while the harness is still ending the work under way. A stop replaces a pause. */
      requested: "pause" | "stop" | null;
    }
  | { status: "awaiting_approval" }
  | { status: "paused"; resumeTo: ActiveStatus }
  | { status: "stopped" }
  | { status: "pull_request_open" };
export type RunStatus = RunState["status"];

export class IllegalRunEventError extends Error {
  override readonly name = "IllegalRunEventError";
  readonly state: RunState | null;
  readonly eventType: RunEventType;

  constructor(state: RunState | null, eventType: RunEventType, why: string) {
    super(`Cannot apply ${eventType} to a run that is ${state?.status ?? "not created"}: ${why}`);
    this.state = state;
    this.eventType = eventType;
  }
}

const active = (status: ActiveStatus): RunState => ({ status, requested: null });

/**
 * Returns the run's state after an event, or throws `IllegalRunEventError` when the event is not
 * allowed. This is the only place that decides a run's state, so a replay always agrees with it.
 *
 * It sees the run and not its attempts. The caller must end the work under way before it records
 * `run.paused` or `run.stopped`, and must check that an approval names the latest brief.
 */
export function applyRunEvent(state: RunState | null, event: NewRunEvent): RunState {
  const reject = (why: string): never => {
    throw new IllegalRunEventError(state, event.type, why);
  };

  if (state === null) {
    return event.type === "run.created" ? active("drafting") : reject("the run does not exist");
  }

  const requireStatus = (...allowed: RunStatus[]) => {
    if (!allowed.includes(state.status)) reject(`allowed only when ${allowed.join(" or ")}`);
  };
  const requested = "requested" in state ? state.requested : null;
  const requireNoRequest = () => {
    if (requested !== null) reject(`a ${requested} was requested`);
  };
  const requireNoStop = () => {
    if (requested === "stop") reject("a stop was requested");
  };

  switch (event.type) {
    case "run.created":
      return reject("the run already exists");

    case "run.brief_ready":
      requireStatus("drafting");
      requireNoStop();
      return { status: "awaiting_approval" };

    case "run.approved":
      requireStatus("awaiting_approval");
      return active("running");

    case "run.checks_started":
      requireStatus("running");
      requireNoRequest();
      return active("checking");

    case "run.sent_back":
      requireStatus("checking");
      requireNoRequest();
      return active("running");

    // Allowed after a request, because the branch may already be on its way to GitHub.
    case "run.pull_request_opened":
      requireStatus("checking");
      return { status: "pull_request_open" };

    case "run.paused": {
      requireStatus("drafting", "running", "checking");
      requireNoStop();
      const { resumeTo } = event.payload;
      const backToAgent = state.status === "checking" && resumeTo === "running";
      if (resumeTo !== state.status && !backToAgent) reject(`it cannot resume to ${resumeTo}`);
      return { status: "paused", resumeTo };
    }

    case "run.resumed": {
      if (state.status !== "paused") return reject("allowed only when paused");
      const { to } = event.payload;
      const backToAgent = state.resumeTo === "checking" && to === "running";
      if (to !== state.resumeTo && !backToAgent) reject(`it resumes to ${state.resumeTo}`);
      return active(to);
    }

    case "run.stopped":
      requireStatus("drafting", "awaiting_approval", "running", "checking", "paused");
      return { status: "stopped" };

    case "run.pause_requested":
    case "run.stop_requested": {
      if (!("requested" in state)) return reject("no work is under way");
      const kind = event.type === "run.stop_requested" ? "stop" : "pause";
      if (state.requested === "stop" || state.requested === kind) {
        reject(`a ${state.requested} was already requested`);
      }
      return { ...state, requested: kind };
    }

    case "run.limits_changed":
      requireStatus("drafting", "awaiting_approval", "running", "checking", "paused");
      return state;

    case "brief.edited":
      requireStatus("awaiting_approval");
      return state;

    case "steer.sent":
      requireStatus("running", "paused");
      return state;

    case "attempt.started":
      requireStatus("drafting", "running");
      if (state.status === "drafting" && event.payload.role !== "brief-writer") {
        reject("only a brief-writer may start before the brief is approved");
      }
      requireNoRequest();
      return state;

    case "check.started":
      requireStatus("checking");
      requireNoRequest();
      return state;

    // The rest report what already happened, so they are never refused. Cleanup and final costs
    // can arrive after a run has ended.
    default:
      return state;
  }
}
