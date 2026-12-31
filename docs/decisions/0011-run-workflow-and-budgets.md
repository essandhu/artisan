# 11. Give each stretch of work its own workflow, and reserve all the money that is left

**Choice:**
- `apps/control-plane` runs one DBOS workflow for each stretch of work: from an approval or resumption until the checks pass, or the run pauses or stops. A paused run has no workflow.
- What to do next is read from the tables inside a transaction that locks the run, and not remembered by the workflow.
- An attempt reserves all the money its run has left, or all the month has left if that is less. With under $0.05 left, nothing starts. Everyone who reserves money or creates a run takes one lock in turn.
- An attempt counts towards the calendar month (UTC) it started in. The monthly limit is a table that only grows, so it shows who changed it.
- A failed attempt pauses the run at once. So does a check that fails three times since a person last stepped in.
- The workflow ends an agent by asking it to stop, then by destroying its sandbox. It keeps trying to destroy the sandbox for as long as it takes, and only then records the pause or stop. `recordRunEvent` also refuses either while an attempt or check is unfinished.
- Starting an attempt or a check records that a sandbox is about to exist, and gives it its key. If the server dies before it learns of the sandbox, recovery asks for it again with that key and destroys it. If the provider cannot answer, the sandbox's own time limit ends it. No agent runs in a sandbox that is not in the log.
- Recovery first stops the agent, records what it spent while nobody was following it, and saves its work. `AgentRunner` has a `find` call for this, so an agent is found by its key even if the server died while starting it.
- An agent that the workflow can no longer reach is ended the same way, because it may still be spending.
- A pause, a stop and a recovery can all close the same run, so they take turns. An interrupted recovery continues after a restart instead of starting again.
- A transcript is kept only if the code it describes was saved. Otherwise the next agent would believe that lost edits are done.
- The next agent gets every message that is not in the transcript it continues, because an agent that crashed may have left no trace of one.
- Approving, pausing, resuming and stopping are small workflows, because each may have to start another one. Creating and steering a run are plain transactions, so that text a person typed never enters DBOS's tables. A command's key is saved in the same transaction as its effect, so a repeat is recognised even after its workflow was cancelled.
- A check may use all the time the run has left. If that runs out, the check could not run and the run pauses at its limit, because this says nothing about the code.
- A run's time counts only while the harness follows an agent or a check, so an outage does not use it up. `attempt.finished` says how long that was.
- Every outside call has a time limit, because one that hangs would hold up a pause and the limits. Stopping an agent, or passing it a message, takes at most the 30 seconds an agent gets to stop. Then the harness takes up to 10 more to read what the agent left, and destroys the sandbox.
- A call that took too long may still finish later. So loading code takes an idempotency key too, and a retry joins the load under way.
- Recovery looks for an agent until it gets an answer. It saves code only if it finds one. Without one, the repo may have been only partly loaded.
- The workflow version is a hash of the source files of `apps/control-plane`, `packages/core` and `packages/db`, and of the installed DBOS version, because workflows save results that all of these shape. At startup, a run whose workflow began with other code has its work ended and is paused.
- `CodeTransfer` in `packages/core` moves commits in and out of a sandbox. Tests use a fake one until task 13.

**Why:** In a trial, DBOS did not continue a workflow after its version changed, and the run stayed marked as running. Short workflows make that rare, and pausing makes it safe. In the tests, a server is killed right after each kind of outside call, and its log comes out the same as that of a server that was never killed.

**Rejected:**
- One workflow for the whole life of a run: it could wait for weeks across many versions of the code.
- Always continuing on new code: changed steps may not match the saved ones.
- A version number changed by hand: forgetting it would go unnoticed.
- Reserving a fixed share for each attempt: a run has one task, so nothing else needs the rest.

**Revisit when:** A run has parallel tasks that must share its money (stage 4), attempts are retried automatically (stage 2), or two servers share one database.
