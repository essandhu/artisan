# 32. Run GitHub's check in parallel, with one result that cannot be skipped

**Choice:**
- GitHub runs the parts of `pnpm check` at the same time, on separate machines: formatting, lint and types on one, and each Vitest project on one of its own. The Docker tests are three projects, so that the longest file has a machine to itself.
- One last job, `check`, gives the result, and is the one to require before a merge. It always runs, and passes only if every other job passed. GitHub counts a skipped job as passed, so no other job should be required in its place.
- Tests are left out only for a pull request into main that changes nothing but `README.md`, `CLAUDE.md` and Markdown in `docs/`. No test reads those. Formatting, lint and types still run. Every push to main runs everything.
- A test that was skipped fails the run in CI, however it was skipped. Elsewhere it does not, because a few tests need what not every computer has.
- A test that checks nothing fails everywhere, through Vitest's `requireAssertions`. The browser tests are left out of this rule, because they check by waiting for something to show, which Vitest does not count.
- `test/check-workflow.test.ts` fails if a Vitest project or a job is left out of the check, and tries the two scripts that decide what may be left out.

**Why:** The check took 7 to 9 minutes, nearly all of it tests that waited for other tests. The repo is public, so more machines cost nothing.

**Rejected:**
- Running only the tests near a change: what a change can break is a guess, and a wrong guess is a skipped check.
- Skipping the whole workflow for documents, with GitHub's `paths-ignore`: a required check would then wait forever.
- Leaving tests out for documents on other branches: a pull request can be moved to main later, and keeps the result it has.
- Vitest's `--shard`: it put the two longest files on one machine.
- Keeping the agent's image and the browser between runs: building the image takes about 80 seconds, but on a machine that finishes before the slowest one. The browser would save about 5 seconds.

**Revisit when:** the check takes more than 5 minutes again, or the machine that builds the agent's image becomes the slowest.
