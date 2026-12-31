# 19. Count model use in the egress proxy, and allow only requests whose cost is known

**Partly replaced by [decision 22](0022-attempt-limits.md):** the proxy now refuses requests that do not fit in an attempt's limit, has the API count the tokens of some of them, and waits for the start of an abandoned answer. The first three limits below no longer apply.

**Choice:**
- The proxy reads each request to the model before it sends it, and writes it anew. So the API gets exactly what was checked.
- Only listed options, tools that run in the sandbox, and content that is in the request itself are allowed. The options inside those, and inside messages, content and tools, are listed too. Nothing looks into a tool's schema or `cache_control`. Anything new in the API is refused until someone adds it to `packages/sandbox/src/model-requests.ts`.
- The models that can be asked are those in the price table there. Fast mode, a choice of region, other models to fall back on, conversations that the API keeps, and summaries made by the API are refused.
- `ModelLedger` in `packages/core` keeps the cost. `modelLedger` in `packages/db` keeps it in the table `model_request`. The proxy cannot use a credential without one, and does not send a request that it could not save first.
- The most a request can cost is saved before it goes out. No token is shorter than a byte, so the size of the request limits its input. A PDF counts as the most a model can read, and a tool is counted again each time that the request refers to it. All of `max_tokens` counts as output, and all of it at the price for a region that costs more.
- A request can ask for at most 128,000 tokens of output, the most that these models write.
- A sandbox can have 64 MB of requests that are not sent to the API yet, and all together 256 MB. Each request must arrive within a minute, and can hold 200,000 values. So no sandbox can keep the others from the model, or the harness from its work.
- When the answer ends, the cost worked out from the API's own token counts replaces that. It is rounded up to a millionth of a dollar.
- An answer that was cut off counts as the input it reported and all the output it asked for. A request that never reached the API, or that was turned away (4xx and 529), counts as nothing. After any other error the highest cost stays, because the API's documentation does not say whether those are charged.
- A credential in a sandbox's spec names the attempt that pays for it. That is kept with the sandbox, so it is still known after a restart.
- `readRunBudget` and `readMonthBudget` count what was measured, or what the agent reported if that is more. Requests that never ended are held back as well, also after their attempt has finished.
- `run.paused` says how much of the run's limit is used, counted in that way. The web app needs it to ask for a limit that is high enough. While a run works, its page shows what the agent reported.

**Why:** What an agent says about its own spending can be false, and code it wrote can use the model too. All of that passes through the proxy. An error in the count can stop a run too early, but cannot let one spend more than it should without anyone knowing.

**Limits:**
- The proxy does not stop anything yet. Task 11 enforces an attempt's limit with these numbers. Until then, code in a sandbox can use up the month for every run with one request that it breaks off: a small PDF with the most output on Claude Fable 5.2 counts as $23.23. No sandbox gets a key before task 11.
- Refusing each request that could cost more than an attempt has left would not work alone, because the highest cost is far above the real one. With Claude Sonnet 5.6, a prompt of 200 KB and 16,000 tokens of output count as $1.08 before the answer starts.
- The Claude Agent SDK asks for up to 128,000 tokens of output each time. With Claude Sonnet 5.6 that is $1.41 at most, which is more than a run's usual limit of $1. While such a request is under way, and after one that was cut off, the run may seem to have nothing left. Task 11 must set a lower maximum.
- Prices are typed in by hand, and a change needs an edit.
- A price that was agreed with Anthropic, or capacity paid for in advance, is not taken into account.
- The proxy trusts what the API says it counted.

**Rejected:**
- Asking the API to count a request's tokens before each one: it takes time, and gives an estimate rather than a limit.
- Reading an abandoned answer to its end, to learn its real cost: that costs real money, to make a number more exact.
- A list of what is refused: a new way to fetch an address would work until someone noticed it.

**Revisit when:** The harness uses another company's models, or the API reports what a request cost.
