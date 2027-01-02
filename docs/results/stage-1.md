# Results of stage 1

These are the first runs of everything together, on January 2, 2027, in a GitHub codespace. They worked on the issues of the [sample app](https://github.com/essandhu/artisan-sample-app) at commit `da19dbb`. Together they cost $0.64. The costs are what Artisan counted from the tokens in each answer. They are not kept up to date.

**Evidence:**
- [`runs.json`](stage-1/runs.json): the three runs that aimed for a pull request, with their cost, why one paused, what each search for real keys reported, and when each event happened.
- [`comparison.json`](stage-1/comparison.json): what each of the 16 compared runs came to, as the program wrote it.
- [`changes/`](stage-1/changes): what each of those 16 runs changed.
- [`judgment.md`](stage-1/judgment.md): how those changes were judged.

The recordings are not here, because they hold everything that the agents read and wrote. Four things on this page come from them: how many files changed, what the comment on the preview said, how agents learned about the library in issue 9, and the tokens in each first request.

## Done when

| For the stage | Result |
| --- | --- |
| An issue becomes a pull request | Yes. [Issue 2](https://github.com/essandhu/artisan-sample-app/issues/2) became [pull request 10](https://github.com/essandhu/artisan-sample-app/pull/10), and [issue 4](https://github.com/essandhu/artisan-sample-app/issues/4) became [pull request 11](https://github.com/essandhu/artisan-sample-app/pull/11) |
| A run that goes over budget stops | Yes. A first run of issue 4 stopped at $0.10 of $0.30 |
| No real key is found in the sandbox | None was found. The search got to the end in one run, and not in the two before it |

### Issue 2: search the list by title or author

Claude Haiku 5.5 wrote the brief, and Claude Sonnet 5.6 did the work with a limit of $1.50.

| Time after the start | What happened |
| --- | --- |
| 0:00 | The run was created from the issue |
| 0:08 | The brief was ready, for $0.0009 |
| 0:30 | A person approved it |
| 1:27 | The agent was done after 4 requests, for $0.0917. It had changed 6 files, with tests |
| 1:51 | The repo's check passed in a clean sandbox |
| 1:56 | The pull request was open. GitHub's own check [passed on it](https://github.com/essandhu/artisan-sample-app/actions/runs/53258085443) half a minute later |

The change does all five things that the issue asks for. Nobody commented on the preview. The agent was done less than a minute after the approval, and the preview ends with it.

### Issue 4: tags, with a limit of $0.30

The agent had spent $0.1011 on 3 requests and had changed 11 files. Then the run paused: "The agent's next request could cost up to $0.26, and the run's limit has $0.19 left." So it stopped before going over and not after. A small limit therefore buys less than it seems to.

### Issue 4 again, with a comment on the preview

This run had a limit of $1 and cost $0.18. To leave time for a comment, the person added to the brief that the agent should wait for 100 seconds after installing. So its times say nothing about speed.

| Time after the start | What happened |
| --- | --- |
| 0:09 | The brief was ready |
| 1:15 | A person approved it, after adding the wait |
| 1:55 | The person picked the status filter in the preview and wrote "Put the tag filter right below this." Artisan named the component and its line for the agent |
| 2:19 | The search for real keys was done |
| 3:16 | The agent got the comment, when its wait ended |
| 4:40 | The agent was done after 7 requests. It had changed 11 files, with tests |
| 5:05 | The repo's check passed in a clean sandbox |
| 5:10 | The pull request was open. GitHub's own check [passed on it](https://github.com/essandhu/artisan-sample-app/actions/runs/53266358426) half a minute later |

The times are from `runs.json`, and that of the search from the time of its file. The comment is from the recording. The tag filter is right below the status filter. Claude tried the change in a real browser, and it does all five things that the issue asks for.

### Real keys in the sandbox

| Run | Searched | Got to the end | Real keys found |
| --- | --- | --- | --- |
| Issue 2 | 2,314 MB | No | None |
| Issue 4, stopped at its limit | 2,326 MB | No | None |
| Issue 4 again | 2,943 MB | Yes | None |

In the last run, the search went through all 2.9 GB of what it reads in the agent's sandbox, and found none of the real keys. The agent had used Claude before that, and was still at work.

In the two runs before, it had looked at 2.3 GB and found nothing when the sandboxes ended, because real agents were faster than the pretend one in the tests. A sandbox now waits for the search ([decision 33](../decisions/0033-real-program.md)). The last run did not need that, because its agent waited anyway. A test with an agent that is done at once shows it.

The sandbox is searched once, and not again after that. The search does not read the memory of processes, or look inside compressed files.

## With and without web lookup

Claude Haiku 5.5 did four issues, each twice with lookup and twice without ([decision 34](../decisions/0034-compare-lookup.md)).

**No agent looked anything up.** All 16 changes passed the repo's check. So these runs do not show whether lookup helps, only that agents do not use it for work like this.

Each row is the mean of two runs.

| Issue | Lookup | Passed | Cost | Requests | Minutes | Lookups |
| --- | --- | --- | --- | --- | --- | --- |
| 3. Choose the order of the list | With | 2 of 2 | $0.0140 | 18 | 1.7 | 0 |
| | Without | 2 of 2 | $0.0126 | 11.5 | 1.4 | |
| 5. Export the list as CSV | With | 2 of 2 | $0.0127 | 15.5 | 1.4 | 0 |
| | Without | 2 of 2 | $0.0138 | 18.5 | 1.9 | |
| 6. Follow the device's dark mode | With | 2 of 2 | $0.0152 | 21.5 | 1.9 | 0 |
| | Without | 2 of 2 | $0.0132 | 17 | 1.9 | |
| 9. Use the list with keyboard shortcuts | With | 2 of 2 | $0.0258 | 25 | 2.1 | 0 |
| | Without | 2 of 2 | $0.0260 | 22 | 2.7 | |

- All 16 runs cost $0.27. One cost $0.010 to $0.032.
- The differences are no larger than those between two runs of the same kind, as the next table shows. The one exception is the time for issue 9: 32 seconds between the means, and up to 30 between two runs of the same kind.
- The agents did have the tool. For each issue, the first request with lookup was exactly 207 tokens longer than without. That is in the last column, which was counted from the recordings.
- Issue 9 needs a library that is recent and little known. All four agents installed it and read the types and code that came with it. That was enough.

Each run, with the letter that it had while it was judged:

| Run | Lookup | Cost | Requests | Minutes | Tokens in the first request |
| --- | --- | --- | --- | --- | --- |
| 3-a | Without | $0.0129 | 10 | 1.4 | 8,346 |
| 3-b | With | $0.0166 | 22 | 1.9 | 8,553 |
| 3-c | Without | $0.0122 | 13 | 1.5 | 8,346 |
| 3-d | With | $0.0113 | 14 | 1.4 | 8,553 |
| 5-a | With | $0.0134 | 16 | 1.5 | 8,619 |
| 5-b | With | $0.0119 | 15 | 1.4 | 8,619 |
| 5-c | Without | $0.0102 | 13 | 1.3 | 8,412 |
| 5-d | Without | $0.0174 | 24 | 2.5 | 8,412 |
| 6-a | Without | $0.0125 | 16 | 1.8 | 8,348 |
| 6-b | Without | $0.0140 | 18 | 1.9 | 8,348 |
| 6-c | With | $0.0200 | 28 | 2.2 | 8,555 |
| 6-d | With | $0.0104 | 15 | 1.5 | 8,555 |
| 9-a | Without | $0.0277 | 24 | 2.9 | 8,534 |
| 9-b | Without | $0.0243 | 20 | 2.4 | 8,534 |
| 9-c | With | $0.0199 | 18 | 2.0 | 8,741 |
| 9-d | With | $0.0316 | 32 | 2.3 | 8,741 |

### How the changes were judged

Claude read all changes and wrote [its judgment](stage-1/judgment.md) before it opened `comparison.json` or the recordings, which say who had lookup. The names of the runs do not say it. Nobody else watched that, so for the order there is only Claude's word. The changes are here to be judged again.

Then it ran the repo's check on each change again, and tried each in a real browser with one script for each issue, which checks what the issue asks for. All 16 did that. The script was not kept.

Two differences are worth naming. In one run of issue 9 with lookup and one without, Alt+1 to Alt+4 do nothing while someone types in a field. The issue asks for that only with Alt+N. The other differences are small, such as a control without styles.

## What follows

- Nobody needs to approve single lookups now, because there were none ([decision 27](../decisions/0027-web-reader.md)).
- A fast agent leaves no time to look at the preview. Whether it should stay open after the agent is done is an open question for after stage 1.
