# 8. Change a run's state only through events

**Choice:**
- `packages/core` defines every event with a Zod 4 schema. One function, `applyRunEvent`, takes a run's state and an event, and returns the new state or refuses the event.
- Each event type names who may record it. An agent can never approve, edit, steer, resume, stop or raise a limit.
- A run counts as paused or stopped only once its agent has stopped. A request is recorded first and blocks new work.
- There is no "failed" state. An unexpected error pauses the run with a reason.
- Every model cost belongs to an attempt, including drafting the brief. Money is whole millionths of a dollar, and an attempt's cost is recorded as a running total.
- While a run is drafting, only a brief-writer may start. Every other role waits for a person to approve the brief.
- Streamed agent text is not a run event. It is stored apart, with its own position.
- `applyRunEvent` sees the run and not its attempts. The workflow must end the agent before it records a pause or stop.
- Schemas also refuse contradictions: a check passes exactly when its exit code is 0, an attempt includes a question exactly when it needs input, and it says why exactly when it failed. Text containing a null character or half of a character is refused, because Postgres cannot store it.
- A failure has a code for each cause the harness recovers from differently, and `other` for the rest.
- Once runs have been recorded, changing an event's payload means adding a new version of it.

**Why:** The stored state and a replay come from the same function, so they cannot disagree. "Paused" can be trusted to mean that nothing is spending. The Claude Agent SDK already requires Zod 4.

**Rejected:**
- One general `run.status_changed` event: a pause, an approval and a pull request each carry different facts.
- Marking a run paused as soon as someone asks: the agent could still be spending.
- Recording each cost as an increase: a repeated report would count twice.
- Task start and finish events in stage 1: with one task they would repeat the run's own events. Stage 4 adds them.

**Revisit when:** A run needs parallel tasks, or review comments on a pull request can restart a run.
