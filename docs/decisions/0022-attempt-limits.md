# 22. Refuse a request to the model unless the most it could cost fits in the attempt's limit

**Choice:**
- The egress proxy sends a request only if its highest possible cost fits in what its attempt has left. What requests under way could cost counts as used. So a request that is broken off can take no more than the attempt had reserved, and a limit is never passed. The user chose this over letting one last request go over. Looking something up on the web is the only exception ([decision 26](0026-web-reader.md)).
- An attempt can use only its own model, and nothing once it has ended.
- The size of a request limits its cost, but is often several times too high. If a request does not fit by its size, the proxy has the API count its tokens, which is free, and assumes 5% more than the count. The count is of what is left after the API clears old content, if the request asks for that.
- Keeping text in the cache counts at the price for five minutes, unless the request asks for longer.
- When a sandbox gives up on a streamed request, the proxy waits up to a minute for the first event of the answer, which says how much was read. Then it ends the request. Only the output still counts at its highest.
- When an attempt's sandbox is gone, the control plane waits for its last requests to end, for up to 65 seconds. Only then does it record what the attempt spent and whether the run has to pause.
- A request that has to wait for others to end gets the status 529, so that programs try again. One that cannot fit is noted in the table `model_refusal`, and the control plane stops the agent.
- The pause says how much the next request could have cost. The web app suggests a limit that has room for it. No new agent starts until there is room for it.
- What the proxy measured is recorded as the attempt's spending. The agent's own reports count only if nothing was measured, as with fake agents.

**Why:** Without this, one request that a sandbox broke off could count as $23.23 and use up the month for every run. A limit that can be passed would also let several runs together pass the monthly one. A count from the API brings the highest cost of an ordinary request close to the real one. For Claude Sonnet 5.6, a prompt of 240 KB with 60,000 tokens and 16,000 tokens of output goes from $1.25 at most to $0.35.

**Limits:**
- An attempt stops with some of its limit left. With Claude Sonnet 5.6 and the prompt above, a run with a limit of $1 pauses near $0.65, so $1.50 suits it better. With Claude Haiku 5.5 the difference is a cent or two.
- The API calls its count an estimate that can be off by a small amount. If it were off by more than 5%, a request could cost slightly more than was held for it. It still counts in full.
- Any program in the sandbox can send a request that is too large, and so end its own attempt.
- A request that a killed harness left unfinished goes on counting at its highest.

**Rejected:**
- Letting the last request go over the limit: a run would use all of its money, but could end about $0.35 over with Sonnet.
- Counting every request first: it takes time, and most fit by their size.
- Going by size alone: most requests to Sonnet would be refused with the usual limit of $1.
- Lowering the output that a request asks for when little is left: answers would be cut off in the middle of an edit.

**Revisit when:** Real runs show how much of a limit is left unused, or the API reports what a request can cost.
