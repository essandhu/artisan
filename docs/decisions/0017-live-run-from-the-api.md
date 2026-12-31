# 17. Read a live run with `fetch`, and let hidden pages go

**Choice:**
- `ApiRun` in `apps/web` is the `RunSource` for a run on the control plane. The page `/runs/{id}` shows it with the same screen that plays recordings.
- It reads the event stream with `fetch` and not with the browser's `EventSource`, and asks for what follows the last thing it has (`?after=12-3`). It ignores anything that it already has, so nothing shows twice.
- It connects again after one second, and then after up to five. Silence for 40 seconds counts as a dead connection, because the server sends something at least every 15.
- While it is not connected, the page says so and its clock stands still. Commands can still be sent, because they go to the other address.
- Browsers open at most six connections to one address, across all tabs. So a page that nobody can see closes its stream, and goes on from the same place when it is looked at again. Any number of runs can be open in tabs, with up to six in view at once.
- What an agent wrote is placed by `afterSeq` and `part`. Chunks with no action or message between them are shown as one text.
- A person approves the brief on this page, with the limits that the run was created with. A recording's approval still plays by itself.
- A command that is sent again before the run has moved keeps its idempotency key, so a double click or a second try after a lost answer takes effect once.
- Refusals are worded in the web app, from the code that the API gives.
- `pnpm dev:fake` starts the control plane and its API with a fake agent and fake sandboxes, and prints the address of a run to approve. It uses a database of its own, `artisan_fake`, so that made-up money never counts towards a real month.
- The browser tests start that same program, and cut its connection through a small proxy.

**Why:** An `EventSource` does not say why it was refused, may give up for good after an error, and hides the server's signs of life. A run can also be over, unknown or out of reach, and a person needs to know which. Continuing a stream is exact ([decision 12](0012-api-and-secret-removal.md)), so closing it costs nothing but a short read.

**Limits:**
- With more than six runs in view, in windows side by side, the next one says that it is not connected until another is hidden or closed. Its commands still work.
- A hidden page does not learn that its run needs a person. Notifications would need one shared stream for all runs.
- There is no list of runs yet, so a run is opened by its address.
- The page cannot show the brief that it approves. The API has no way to read one until task 12.
- A fake run ends once its checks have passed, and then says that it is opening the pull request. Task 13 adds that step.
- A fake agent lives in memory. After the program restarts, its run pauses and can go on with a new agent.

**Rejected:**
- One stream for all runs, shared between tabs through a worker: it needs a new address in the API and a second program in the browser, to help only someone with seven windows in view.
- HTTP/2, which has no such limit: browsers want a certificate for it, even on this machine.
- More names for the same server: each adds only six connections, and the server would have to accept more hosts.
- Starting the fake control plane inside the web app: it would hide that the two are separate programs.

**Revisit when:** The control plane is hosted, which brings HTTP/2, or the app lists several runs at once.
