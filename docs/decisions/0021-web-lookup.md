# 21. Keep the web away from the agent, and let a separate reader look things up

**Choice:**
- The agent that works on the code has no web search and no web fetch. Its sandbox reaches only the hosts that are listed for the repo, such as its package registry and documentation sites.
- For anything else it asks a question. A separate reader, which cannot see the repo, finds the answer and returns it in short, with its sources. The agent never opens a page through it, or names an address for it to open.
- By default the reader uses only the documentation sites that the repo's settings list. Searching the whole web is a setting for each repo, and is off at first.
- The reader opens only listed sites and pages that a search returned.
- Questions are short, checked for known secrets, and recorded with the pages that were read. Their cost counts against the run's budget.

**Why:** A web page can hold hidden instructions. An agent that reads any page, has the repo's code and can open any address could be tricked by one page into sending that code away. Splitting these between two agents means that no single one can do all of it. Without any lookup, an agent relies on what it knew when it was trained, which matters most for new or fast-changing libraries.

**Limits:**
- A question can still carry some of the repo's code, as long as it holds no known secret.
- A bad page can still lead to a wrong or harmful answer. What protects against that is the same as for any of the agent's work: no keys in the sandbox, checks in a clean one, and a person's review before anything is merged.
- A listed host can receive data from the sandbox directly ([decision 16](0016-egress-proxy.md)).

**Not built yet:** The hosts for each repo come with task 11c of the [plan](../plans/stage-1.md), and the reader with task 11d.

**Rejected:**
- Open web search for the agent: one page could do everything described above.
- Running the agent's searches outside the sandbox, without a separate reader: the agent would still read whole pages, and could put code in the addresses it asks for.
- No lookup at all: safest, but likely to give worse work with unfamiliar libraries.

**Revisit when:** Task 15 has compared the same issues with and without lookup.
