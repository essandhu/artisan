# 27. Let Claude's own web tools do the looking up, in a request that holds only the question

**Choice:**
- The reader of [decision 21](0021-web-lookup.md) is one request to Claude Haiku 5.5, with the web search and web fetch tools of the Claude API. Anthropic's servers search and open the pages. Neither the harness nor a sandbox connects to them. `WebReader` in `packages/core` is the interface, and `ClaudeWebReader` in `packages/sandbox` the first reader.
- The request holds our rules, the question and the sites. It has nothing else of the run, and no tool that reaches the repo.
- The agent asks with its `look_up` tool. That sends the question to the egress proxy, which is the sandbox's only way out. A repo without sites and without the whole web has no such tool.
- The sites are a setting of their own, `repo.lookup_sites`, apart from `repo.allowed_hosts`. So a site that is only read cannot receive anything from the sandbox. `repo.lookup_whole_web` opens the rest of the web, and is off at first.
- The harness refuses a question that is over 500 characters, holds a known secret, or holds a web address, also one without `https:`. The API is also told not to open addresses from the question (`url_sources`). On listed sites the reader may follow links. On the whole web it may open only what a search returned.
- The harness compares the pages that were found, opened or only asked for with these rules afterwards, and drops the answer if one breaks them. A result whose shape it does not know counts as a failure.
- The harness lists the sources itself, from the pages that were read, and does not take them from the answer's text. Without a page there is no answer, because it would come from the model's memory.
- Each repo sets how many questions an attempt may ask, in `repo.lookups_per_attempt`. It is 10 at first, which also counts refused ones, and 0 turns lookups off. A change also applies to an agent at work. A question, its answer, its pages and its cost are in the run's event log and in the live run.
- While a question is open, $0.15 of the attempt's limit is held for it. If that does not fit, the question is refused and the agent goes on without an answer. Afterwards the real cost counts, with $0.01 for each search. A run has one question looked up at a time, and no more once the cost of one is not known.
- An answer is cut to 4,000 characters, cleared of known secrets, and given to the agent as data from web pages. If a lookup failed, the agent is told why but not which pages were read, because their addresses and titles could be a stranger's words. People still see them in the run.
- `pnpm try:lookup` asks the real reader three questions. One names a made-up address and skips the harness's own check, to see that the API does not open it.

**Why:** A fetcher of our own would have to guard against addresses on the local network, endless pages and redirects, and would still need a search provider. The API has these tools, with limits on sites and on where an address may come from. With the sites kept apart, adding documentation gives the sandbox no new place to send code to.

**Limits:**
- Questions reach Anthropic and its search provider. In one attempt they can carry up to 5,000 characters, which could be code without a known secret in it.
- A page can still put a wrong or harmful instruction in an answer. The agent is told that answers are data, but that is no guarantee.
- A site includes everything below it, so `github.io` would include the pages of everyone there. List only sites where strangers cannot publish.
- $0.15 is a guess and not a maximum, so a lookup can take an attempt past its limit, which [decision 22](0022-attempt-limits.md) otherwise rules out. The API limits neither the length of search results nor that of PDFs. One request may read everything again up to 10 times, with up to a million tokens each time. At $0.50 per million that is about $5, or $5.50 where a region costs more. A long PDF on a listed site is the likeliest cause. A cost that is known counts in full, and nothing more can then be sent. If the answer is cut off, takes over a minute or is lost, its cost is not known and only the $0.15 counts. The agent can go on with what is left, but nothing more is looked up in that run. So at most one lookup goes over, unless a person then raises the limit. The user allowed this for lookups only, on January 1, 2027, and nothing else may pass a limit.
- On the same day the user chose that an agent may finish its work after a lookup whose cost is not known, as long as people can see what is estimated. So the event marks such a cost as an estimate. The live run and Usage show it with its amount and the reason, and it is part of the budget that they show.
- People use their own API key, so they pay for that. The web app says so where a run is approved and under Usage, with all three amounts: $0.03 expected, $0.15 held, and $5.50 at worst. They are in `LOOKUP_COST` in `packages/core`. The first two real lookups cost $0.013 and $0.014, with one search each. The $0.03 stays until there are more, because a lookup may search three times. A spending limit for the workspace in the Claude Console is a second guard.
- If the harness stops during a lookup, its answer is lost and the whole $0.15 counts. Nothing more is looked up in that run.
- An organization can turn web search or web fetch off in the Claude Console. Every question then fails, with a hint about that.
- Names of functions with a slash between them, such as `Promise.all/allSettled`, look like an address and are refused. The agent is told how to ask instead.
- A site's name alone, such as `evil.example`, is let out in a question, because `socket.io` looks the same. The API is told not to open it.
- The comparison afterwards depends on what the API reports. It cannot see a page that the API does not mention.

**Rejected:**
- One list for both the sandbox and the reader: simpler, but every documentation site would then be a place to send code to.
- Opening addresses from the agent if they are on a listed site: handy, but an address can carry data, and decision 21 rules it out.
- Letting the reader filter pages with programs of its own, which newer versions of the tools do: it might save tokens, but what was opened would be harder to check.
- Ending the attempt when a question does not fit in its limit: the agent can often finish without the answer.
- Holding the $5.50 that one could cost: nothing could be looked up with the usual limit of $1.
- Asking a person to approve each lookup: the agent would stand still until someone answers. In the first eight real runs that could look things up, no agent did, so there is nothing to approve yet ([results](../results/stage-1.md)).
- A reader of our own that opens and shortens pages itself: the limit would always hold, but it needs a search service and much more code.
- Counting $5.50 when a cost is not known: spending would really stop, but each timeout would pause the run and use up much of the month's limit, for a lookup that probably cost a few cents.

**Revisit when:** agents look things up often, real lookups cost much more or less than $0.03, or a second provider is added.
