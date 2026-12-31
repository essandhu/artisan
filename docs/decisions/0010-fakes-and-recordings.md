# 10. Test every sandbox with one suite, and record runs as two streams

**Choice:**
- `packages/sandbox/test/provider.test.ts` holds the rules for every sandbox provider. A new provider is added to the list at the top and must pass the whole file.
- The suite uses only ordinary Linux commands and the provider interface, so it asks the same of the fake as of a real sandbox. The fake has small stand-ins for those commands, which refuse arguments they would handle differently. A test can supply more, such as a `pnpm` that fails.
- The suite settles points the interface left open. Once a sandbox is gone, every call that uses it fails with `lost`, except `destroy`. A command that was killed or timed out has no exit code. Relative paths start where commands start.
- A recording is a JSON file with the run's event log and, for each attempt, the events its agent reported. The live view shows the first, and the fake agent plays the second.
- The fake agent plays the next attempt recorded for the role it is asked for. It obeys steering, stopping and limits, so its events can differ from the recording.
- Loading a recording checks its schema. Tests check that its log is a legal run and agrees with its agents' events.

**Why:** A fake is only useful if real providers behave the same way, and one suite is how that is known. The live view can be built on recordings before the workflow exists, and agent text is not in the event log, so a recording needs both streams.

**Rejected:**
- Recording only the agent's events: the view would have no phases, checks or budget to show until the workflow is built.
- Building the run's log from the agent's events: that would be a second copy of the workflow's logic.
- Running the fake's commands on the developer's machine: tests would depend on that machine, and nothing would isolate them.

**Revisit when:** A real provider cannot keep one of the suite's rules, or real recordings become too large for the repo.
