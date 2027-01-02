# 34. Compare runs with and without web lookup one after the other, and judge the changes blind

**Choice:**
- `pnpm try:compare` does four issues of the sample app, each twice with lookup and twice without. It is built on the same program as `pnpm try:agent`, so it opens no pull requests, and the text of the issue is the brief.
- Only the list of lookup sites differs between two runs of an issue. Those that have it can ask about the documentation of what the app uses. The commit to start from and the text of each issue are read once and kept, so a change of main in between makes no difference.
- With and without take turns, and so does which comes first.
- The name of a run, such as `issue-3-b`, does not say whether it had lookup. So its changes can be judged before anyone looks that up in `comparison.json`.
- `comparison.json` has the plan and what each run came to. Starting the program again goes on with the runs that have no result. It first looks for a run that had ended just before a crash, so that it is not paid for twice. A run that reached its own limit, or whose check kept failing, counts as a result. One that was stopped, or that met a fault, or the limit of all runs together while its own had room, does not, and the comparison stops there. The same goes for a run with a lookup that never reached the web, for example because web search is turned off. Its agent could not look things up after all.
- After a lookup that cost more than the $0.15 held for it, or whose cost is not known, no agent can look up anything more, the run is finished, and no other starts. Starting the program again does not change that.
- Only one of these programs can run at a time, which the lock of [decision 33](0033-real-program.md) makes sure of.
- All runs together may cost $2, and each $0.40. They have a database of their own, `artisan_compare`, which counts this also from month to month, and again before each run. A run starts only if its whole limit is left, because an agent with less could be refused a lookup that others were allowed.

**Why:** [Decision 27](0027-web-reader.md) left open how often agents look things up, what that costs and whether it helps. The two kinds of runs have to differ in nothing else to show that.

**Limits:**
- Four runs for each issue show how often lookups happen and what they cost. They can hint at whether lookup helps, but cannot prove it.
- The recording of a run shows its lookups, so whoever judges the changes must not read it first.
- An agent can install a package and read what comes with it, also without lookup.

**Rejected:**
- Doing runs at the same time: faster, but a lookup that costs too much could not stop the others.
- Stopping the run itself after such a lookup: its agent can still finish within its limit, and what was paid for it is not lost.

**Result:** In 16 real runs, no agent looked anything up, and every change passed. The runs cost $0.27. They do not show whether lookup helps, because it was never used ([results](../results/stage-1.md)).

**Revisit when:** agents start to look things up, for example in larger work.
