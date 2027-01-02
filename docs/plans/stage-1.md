# Stage 1: one verified run

Stage 1 takes one brief to one verified pull request, using one agent, with a live view of the run.

**Done when**

- An issue in the sample app's repo becomes a pull request.
- A run that goes over budget stops.
- No real key is found in the sandbox.

Status: in progress.

## Scope

| In stage 1 | Left for later |
| --- | --- |
| Brief from text, image, file or GitHub issue | Splitting work across agents (stage 4) |
| One task per run, on one branch | Resuming the agent after its sandbox dies (stage 2) |
| One check command per repo, stored in its settings | Workflow file, presets and review step (stage 3) |
| Checks in a clean sandbox | Locked tests (stage 3) |
| Live run and app preview; steer, pause, stop; comments on the preview | Choosing a design before the build (first after stage 1), replay timeline (stage 2) |
| Limits per run and per month | Presence and repo map (stage 5) |
| Control plane on localhost, one user | Sign-in for people, and Workload Identity Federation for the Claude API ([decision 20](../decisions/0020-claude-api-sign-in.md)). Both are needed before anything is hosted |

## Planned layout

```text
apps/web              Next.js app
apps/control-plane    Node service: API, workflows, integrator
packages/core         Event schemas, interfaces, run states
packages/db           Tables, migrations, event log
packages/sandbox      Sandbox providers and egress proxy
packages/runner       Agent runners, fake and real
```

The sample app lives in its own repo, because the harness needs to open pull requests against it.

## Tasks

Each task is one session and one pull request. "Needs" lists the tasks that must be merged first. **Plan first** means agreeing the approach with the user before writing code.

### Foundations

- [x] **1. Workspace and checks.** Set up the pnpm workspace, strict TypeScript, Vitest, linting, and Postgres through Docker Compose.
  - Needs: nothing
  - Done when: one command runs tests, lint and type checks, GitHub Actions runs the same on every pull request, and `CLAUDE.md` lists the real commands.

- [x] **2. Events and interfaces. Plan first.** Define the event types with schemas, the run states and allowed moves between them, and the three interfaces in the [design](../design.md#interfaces).
  - Needs: 1
  - Done when: tests reject an invalid event and an illegal state change, and the user has reviewed every event type. All later tasks build on these.

- [x] **3. Database and event log. Plan first.** Add tables for repo, brief, run, task, attempt, check result and event, plus one function that writes a state change and its event together.
  - Needs: 2
  - Done when: tests against real Postgres show that a failed write leaves neither behind, and that parallel writers produce `seq` values with no gaps or repeats.

- [x] **4. Fake agent and fake sandbox.** Build in-memory versions of both interfaces. The fake agent plays a recorded run at normal or full speed. Write the first recording by hand, along with one failing and one over-budget recording.
  - Needs: 2
  - Done when: the same shared test suite that later providers must pass runs against the fake sandbox.

### A run without tokens

- [x] **5. Run workflow and budgets. Plan first.** Use DBOS to take a run from approved brief to finished checks, with pause, stop, and budget reserved before each attempt. End the agent before recording a pause or stop, because `applyRunEvent` cannot check that ([decision 8](../decisions/0008-events-and-run-states.md)). Write events through the DBOS data source, never in an ordinary DBOS step ([decision 9](../decisions/0009-database-and-event-log.md)).
  - Needs: 3, 4
  - Done when: a fake run finishes, an over-budget run pauses without starting anything new, the monthly limit blocks a new run, and a restarted server continues from the last finished step.

- [x] **6. API and live events.** Add HTTP commands for creating, approving, steering, pausing and stopping a run, plus an event stream that continues from the last `seq` seen. This is the first task to store text a person typed, so also remove known secret patterns before anything is stored. Do it inside `recordRunEvent` and `saveBrief`, so that no caller can skip it, because events and briefs can never be changed afterwards. Keep the removal in one shared function. Any task that stores agent text or transcripts, which do not pass through those two functions, must call it too and test that it does.
  - DBOS also stores what each workflow is given and what each step returns, which includes an agent's action summaries, questions and failure messages. The `artifact` table stores check output. Remove secrets before both, and include DBOS's tables in the test. Pausing and stopping take no note yet, because it would be stored there too ([decision 11](../decisions/0011-run-workflow-and-budgets.md)).
  - Needs: 5
  - Done when: a client that disconnects mid-run receives every event exactly once after reconnecting, and tests against real Postgres find no known secret pattern in a stored event, brief or table row.

- [x] **7a. Live run view on recordings. Plan first.** Show the run's phase, agent activity, changed files, check results and spend against the limit, with steer, pause and stop. Build it on the `recordings` in `packages/runner` ([decision 13](../decisions/0013-live-run-view.md)).
  - Needs: 4
  - Done when: a recorded run can be followed and stopped in the browser, by mouse or keyboard, and the user has approved the look.

- [x] **7b. Store and stream what the agent writes.** Save the agent's own words apart from the event log, in short chunks, and stream them to the browser with the events, so that a live run can show them as a recording does.
  - Needs: 6
  - Remove secrets from the text before it is stored, with the shared function in `packages/core`. Remove them before the text is cut into chunks, because a secret split between two chunks would not be recognised.
  - Done when: a client that reconnects gets each chunk exactly once, in order with the events, and a test against real Postgres finds no known secret pattern in the stored text, even when the agent wrote the secret in pieces.

- [x] **7c. Connect the live run view.** Write a `RunSource` that reads a run from the API and sends it commands, next to the one that plays recordings.
  - Needs: 7a, 7b
  - Stream events from `eventsUrl` and send commands to `url`, so that open pages cannot hold up a stop. More than six runs can be open, because a hidden page lets go of its stream ([decision 17](../decisions/0017-live-run-from-the-api.md)).
  - Connecting it also needs a small program that starts the control plane and `startApi` with the fake agent and sandbox, and offers a brief to approve. This is `pnpm dev:fake`.
  - Done when: a fake run on the control plane can be followed and stopped in the browser, with the agent's words, and the page catches up after a dropped connection.
  - The stream sends the agent's words with the event name `text`. Order them by `afterSeq` and `part`, not by time, because two things can happen in one millisecond ([decision 15](../decisions/0015-agent-text.md)).

### Real sandboxes and a real agent

- [x] **8. Docker sandbox.** Implement the sandbox interface on local Docker, with CPU, memory and time limits. Add it to the list at the top of `packages/sandbox/test/provider.test.ts` ([decision 10](../decisions/0010-fakes-and-recordings.md)).
  - Needs: 4
  - The fake sandbox's three known gaps, in odd paths, very long times and `printenv constructor`, are fixed, and the shared suite now tests them ([decision 14](../decisions/0014-docker-sandbox.md)).
  - Done when: it passes the shared suite from task 4, including reattaching to a running command and returning the same sandbox for a repeated create.

- [x] **9a. Egress proxy. Plan first.** Give sandboxes no direct network access. A proxy outside them allows only listed hosts and adds the model key to matching requests ([decision 16](../decisions/0016-egress-proxy.md)).
  - Needs: 8
  - Also remove the exact keys that the harness holds from everything that is stored, whatever they look like. Patterns alone cannot find a key with no known shape ([decision 12](../decisions/0012-api-and-secret-removal.md)). `SecretStream` does it too, for a key that an agent writes in pieces.
  - Give agents and checks separate network settings. A check runs code that an agent wrote and has no attempt to count spend against, so its sandbox gets no model key.
  - Done when: a test finds no key in the sandbox's environment, files or processes, an unlisted host is refused, and a direct IP address is refused.

- [x] **9b. Count model use.** Measure each attempt's model use in the proxy, because a cost reported from inside the sandbox can be false. The approach was agreed with 9a ([decision 19](../decisions/0019-model-use.md)).
  - Needs: 9a
  - Before a request goes out, save the most it could cost under its attempt. Replace that with the real cost when the answer ends. If the harness crashes or the answer is cut off, the highest possible cost stays.
  - Refuse requests that make the model's own servers fetch an address, because that gets around the list of hosts: web search, web fetch, hosted code execution, remote MCP servers, and images or files given as an address. Refuse models with no known price, and options that change the price.
  - Done when: an attempt's model use is counted even when the sandbox reports none, a harness that is killed during a request counts too much rather than too little, each kind of request above is refused, and the real API has been tried as below.
  - At the end, send a few very short requests to Claude Haiku 5.5 through the proxy, by hand and not in the automated tests, with `pnpm try:model`. Check that the real API accepts them, and that the measured use matches the tokens it reports.
  - Spends tokens: less than a cent, agreed. The user sets the API key on the machine that runs it. Say so before the run.
  - Tried on December 31, 2026, on Windows with Node 25.6.1: all nine requests did what they should, and the measured use matched the API's. It cost $0.0043.

- [x] **10. Sample app, in its own repo.** Build a small React app with a fast test suite, one planted bug, and issues for a few features, some overlapping on purpose.
  - Needs: nothing
  - Done when: its tests run in under 30 seconds, and the planted bug is described in an issue but not caught by the tests.

Task 11, the Claude agent, was too large for one pull request, so it is split into 11a, 11b and 11c. The user agreed the approach for all three on December 31, 2026.

- [x] **11a. Limits for each attempt, and sign-in.** Refuse requests to a model that could cost more than their attempt has left, record spend from what the proxy measured, and sign in to the Claude API with the `ant` CLI ([decision 22](../decisions/0022-attempt-limits.md), [decision 20](../decisions/0020-claude-api-sign-in.md)).
  - Needs: 9b
  - Done when: an attempt that reaches its limit stops even if it reports no spend, a request that is broken off cannot use up more than its attempt had left, an ordinary request to Claude Sonnet 5.6 still fits in a new run's limit, an attempt cannot use another model, and the proxy asks for a new token as the old one runs out.
  - `pnpm try:model` also tries the counting and the sign-in with the real API, for less than a cent. A person runs it, and it has not been run since this task.

- [x] **11b. Fixes before a real agent runs.** Each starts with a failing test.
  - Needs: 9b, 14
  - Done when: each problem below is fixed, with a test.
  - In the preview ([decision 18](../decisions/0018-app-preview.md)):
    - A page could send data to any server with WebRTC, and small amounts with connection hints or name lookups. The gate now sends the header `Connection-Allowlist`, and a browser without it shows a message in place of the preview.
    - The page could take the keyboard focus from the web app for a few seconds after a click in it. The web app now covers the page for those seconds. If the page still takes the focus, it is loaded again and the focus goes back. The user had agreed to hide the frame instead, but a hidden page still gets the keys.
  - In the control plane. The last review of task 5 found these:
    - An agent that was out of reach for about 30 seconds had its transcript lost, and was not told to stop. The control plane now looks for it until it is found or its sandbox is gone ([details](https://github.com/essandhu/artisan/pull/8#discussion_r5106661454)).
    - An agent that finished while out of reach had its result or question ignored. Both now count ([details](https://github.com/essandhu/artisan/pull/8#discussion_r5106670823)).
    - Slow setup used up the agent's own time, so a run could keep pausing without getting anywhere. Now only the time in which the agent was followed counts. Its sandbox still ends at a fixed time, so the agent is stopped ten minutes before that, to save its work ([details](https://github.com/essandhu/artisan/pull/8#discussion_r5106670744)).
    - Time when the server was down could count as work after a later deploy. The time followed so far is now saved ([details](https://github.com/essandhu/artisan/pull/8#discussion_r5106661646)).

- [x] **11c. Claude agent.** Run the Claude Agent SDK inside the sandbox behind the runner interface, with steering, stopping and questions to the person. Before recording or resuming a transcript that a sandbox names, check that it belongs to that attempt, or store it from the control plane and assign its id there. Save real runs as recordings.
  - Needs: 10, 11a, 11b, 13a
  - Done when: it fixes the planted bug using a cheap model, the recorded cost is compared with the design's estimate, and a transcript from another run is refused.
  - Also record `file.changed`, which nothing does yet. The harness finds the changed files itself.
  - Set `CLAUDE_CODE_MAX_OUTPUT_TOKENS` to 16,000. The SDK asks for up to 128,000 tokens of output, which alone could cost $1.41 with Sonnet. Then hardly any request would fit in a run's limit.
  - Every request must use the attempt's model, also those that the SDK sends in the background. The proxy refuses the others. When it refuses one for the limit, the agent must end as `limit_reached`, and not as failed.
  - Give the control plane an `EgressProxy` with the real credential and `modelLedger`. Nothing outside the tests makes one yet.
  - Keep web search and web fetch off, and helper agents too. Let each repo's settings list its own documentation and package sites, which the agent's sandbox can then reach as allowed hosts ([decision 21](../decisions/0021-web-lookup.md)).
  - End each of the agent's messages with a new line, and report an action only after all of the text before it ([decision 15](../decisions/0015-agent-text.md)).
  - Built, and tested with the real SDK in Docker and a pretend model ([decision 25](../decisions/0025-claude-agent.md)). In a real run with `pnpm try:agent`, Claude Haiku 5.5 fixed the planted bug for $0.004, less than half of the estimate. That run is the `realFix` recording. A second run was meant to reach its limit of $0.05, but finished a small feature for $0.019. So no real model has been stopped at a limit yet, only the pretend one. That trial now gets one minute instead.
  - Spends tokens: up to $1 in all on Claude Haiku 5.5, agreed, of which $0.023 is spent. The user runs it on their own computer or in GitHub Codespaces, in a Claude workspace of its own with a spending limit. Say so before each run.

- [x] **11d. Controlled web lookup. Plan first.** Let the agent ask a question about something outside the repo, such as how a library works. A separate reader, which cannot see the repo, looks it up and returns a short answer with its sources ([decision 21](../decisions/0021-web-lookup.md)).
  - Needs: 11c
  - The reader runs outside the agent's sandbox. By default it reads only the documentation sites that the repo's settings list. Searching the whole web is a setting for each repo, and is off at first.
  - It opens only listed sites and pages that a search returned, and never an address from the agent.
  - Questions are short, checked for known secrets, and recorded with the pages that were read. The cost counts against the run's budget.
  - Done when: a question gets an answer with its sources, an address made up by the agent is never opened, a question that holds a known secret is refused, the cost shows in the run's spending, and the reader has no access to the repo. Each has a test.
  - Spends tokens: agree an amount first.
  - Built, and tested with a pretend API ([decision 27](../decisions/0027-web-reader.md)). `pnpm try:lookup` asks the real one three questions. A person ran it on January 1, 2027, and all three passed for $0.028, of the $0.50 agreed. The two real questions cost $0.013 and $0.014, and the made-up address stayed closed. For the one about Node.js, the reader could not open the official docs, said so, and answered from other sites. No real agent has used `look_up` yet.
  - The screen from task 12d writes the three settings: the sites, the whole web, and how many questions an attempt may ask, where 0 means off. Task 15 can list sites with `lookupSites` in the program that `pnpm try:agent` uses.

### Brief to pull request

Task 12 was split into four parts on January 1, 2027, which are done in order. How briefs are drafted was agreed for all of them ([decision 28](../decisions/0028-brief-drafting.md)).

- [x] **12a. Draft a brief from typed text.** Give briefs a fixed shape, add the drafting step with pause, stop, retry and a budget, and let the API read and edit a brief. Use the approved brief for the agent's task and criteria, and for the pull request's title.
  - Needs: 7c, 11c
  - Done when: a typed request becomes a brief that can be edited and approved, and a restart during drafting neither loses the run nor hides a cost.
  - Tested with a pretend API and a fake writer. Real models first drafted briefs in the trial of 12b.

- [x] **12b. Images, files and GitHub issues.** Draft from PNG, JPEG, WebP and GIF images, and from PDF and plain text files, of up to 5 MB each. Draft from an issue of the run's own repo, with its title, text and comments, but without its pictures. Mark quotes from images and PDFs as not checked. Put the originals in the agent's sandbox, outside the repo. Add `pnpm try:brief`.
  - Needs: 12a
  - Done when: each kind of input gives a brief with its sources marked, and instructions hidden in an issue are kept as quoted data.
  - Built, and tested with a pretend API, a pretend GitHub and a writer that obeys a hidden instruction ([decision 29](../decisions/0029-images-files-and-issues.md)).
  - For private repos, the GitHub App needs read access to issues. The user has to add that to the app on GitHub, and accept it where the app is installed. Public repos work without it.
  - Also fixed three small findings from the review of 12a: characters that start a new line in some programs are now written as codes in the draft's request, a key given as plain text is now removed from whatever is stored, and the recorded time of a draft is no longer less than it can take.
  - The review left two findings, which were fixed in a pull request of their own. They only happened when a real agent opened an image or a PDF that its run was given, and cost time or money but no stored data:
    - A transcript was lost after the agent opened a large PDF, so the next agent started afresh. The SDK keeps each file twice as base64, which could pass the limit of 10 MB or look like a secret by chance. Images and PDFs are now searched only for the harness's own keys, and a transcript may have 64 MB ([details](https://github.com/essandhu/artisan/pull/27#discussion_r5118333756)).
    - The egress proxy gave up after 30 seconds when a request was counted, also while it was still being sent. On a slow connection, an agent that opened large files could get stuck. The 30 seconds now begin once the request is sent. Sending has a limit that grows with its size, and ends when the agent stops waiting ([details](https://github.com/essandhu/artisan/pull/27#discussion_r5118333812)).
  - In a real run with `pnpm try:brief`, all 8 drafts passed, for $0.043 in all. A draft took 3 to 5 seconds, and cost about $0.001 or less with Haiku 5.5 and about $0.01 to $0.02 with Sonnet 5.6. Both models read the screenshot and both pages of the PDF, and neither repeated the instruction hidden in the issue. This is one run with small inputs, so it says little about large files or other hidden instructions.
  - Spends tokens: the trial drafts from a text, a screenshot, a two-page PDF and an issue with a hidden instruction, once each with Haiku 5.5 and Sonnet 5.6. It was estimated at $0.25 and would stop at $0.50. The one run that the user approved was on January 1, 2027. Ask before another.

- [x] **12c. Screens for a brief. Plan first.** Start a run, and read, edit and approve its brief, with the mouse or the keyboard. Agree a mockup before starting.
  - Needs: 12b
  - Done when: the whole path from an idea to an approved brief works in the browser, by mouse and by keyboard, and shows where each item is from, also where that could not be checked.
  - Where images and PDFs are added, the screen says that secrets in them cannot be found and removed.
  - Built as agreed in a mockup on January 1, 2027 ([decision 30](../decisions/0030-brief-screens.md)). Tested in a browser with a fake writer and pretend issues, so no model has drafted a brief from these screens yet.

- [x] **12d. Screens for repos and runs.** Add a repo, change its settings, and list runs, which so far open only by their address.
  - Needs: 12c
  - The mockup agreed for 12c has the settings screen. The start page then leads to it from where it names the web search setting, and every page gets links to the new screens and back ([decision 30](../decisions/0030-brief-screens.md)). Leaving the start page by any link, and coming back, must not lose what was typed or added. So far, also the link to the recorded runs empties it.
  - A run can pause at the monthly limit, which so far can be raised only through the API. Give it a control too.
  - The message box of a running agent still cuts pasted text at 20,000 characters without saying so. Refuse it with its length, as the start page does.
  - The settings include a preview command and port ([decision 18](../decisions/0018-app-preview.md)), and those for looking things up: the sites, the whole web, and how many questions an attempt may ask, where 0 means off ([decision 27](../decisions/0027-web-reader.md)). The screen says that one lookup can go past the spending limit, with the amounts, and that the person's own API key pays.
  - Done when: a repo can be added and every setting changed there, and a setting that holds a secret is refused ([decision 12](../decisions/0012-api-and-secret-removal.md)).
  - Built ([decision 31](../decisions/0031-repo-settings.md)), and tested in a browser with a fake agent. Adding a repo does not check that it is on GitHub, or that the GitHub App can reach it. So a wrong name shows only once a run needs its code.

- [x] **13a. Move code in and out of sandboxes. Plan first.** Implement `CodeTransfer` from `packages/core` with git: download a repo into a copy that the harness keeps, load a commit from it into a sandbox, and save an agent's files as a commit of the harness's own ([decision 23](../decisions/0023-code-transfer.md)).
  - Needs: 9a, 10
  - Done when: work saved from one Docker sandbox loads unchanged into another, a retry gives the same commit, and a test for each safeguard in the decision passes.

- [x] **13b. Open pull requests.** Once the checks have passed, push a branch and open a pull request, ready for review, through a GitHub App ([decision 24](../decisions/0024-integrator.md)). The approach was agreed with 13a. The run workflow now goes on to the end.
  - Needs: 13a
  - Done when: failing checks block the pull request, a retry finds the existing one instead of opening another, and a push to main is refused.
  - At the end, the user creates the app, adds a rule on the sample app's `main`, and runs `pnpm try:github`, which opens a small real pull request, tries again, and confirms the rule. It uses no model. Tried on January 1, 2027 (UTC), on Windows: it opened one pull request, found the same one again, and found the rule on main.
  - `pnpm dev:real` from task 15a opens pull requests too. `pnpm try:agent` from task 11c opens none.

- [x] **14. App preview.** Show the sandbox's running app inside the live view, in a sandboxed frame on a separate origin.
  - Needs: 7a, 8
  - Done when: the preview updates as the agent edits, and its page cannot reach the web app's session or API.
  - Once there is a preview, runs show that tab instead of Changes, and on a phone it is above the activity. It has the buttons for phone width and full size from the approved mockup.
  - A repo's settings hold the command that starts its app, and its port ([decision 18](../decisions/0018-app-preview.md)). The screen from task 12d writes them.

- [x] **14b. Comment on the preview. Plan first.** Let a person click an element in the preview and write what should change. Send it to the agent as a message that names the element, its file and its component.
  - Needs: 11c, 14
  - The element's details come from a page that an agent wrote, so they are untrusted data. Only the person's own words are an instruction.
  - Done when: a comment on a button reaches the agent with the right file, and text hidden in the page is passed on as quoted data.
  - Built, and tested with a real React app and a fake agent ([decision 26](../decisions/0026-preview-comments.md)). The file is known only for React apps in development mode. Comments have no screenshot yet.

### Finish

Task 15 is split into two pull requests. The user agreed the plan for both on January 1, 2027, with limits of $4 in all: $2 for each program.

- [x] **15a. The real program.** Start everything real behind the web app with `pnpm dev:real`, and search the sandbox of an agent at work for the real keys ([decision 33](../decisions/0033-real-program.md)).
  - Needs: 11c, 11d, 12d, 13b, 14, 14b, and fixes for the two findings listed under 12b
  - Done when: a test with a pretend model and a pretend GitHub takes an issue to a pull request with the same program, and the search finds a key in each place where one is put.
  - The preview command for the sample app was tried in a Docker sandbox.

- [x] **15b. Full run, and with and without web lookup.** Turn a real issue in the sample app into a pull request and check all three "done when" items for the stage. Also run the same few issues with and without web lookup, to see how much it helps.
  - Needs: 15a
  - Done when: the evidence is saved in the repo with private content removed, and measured costs replace the estimates in the design, and the results with and without web lookup are compared.
  - With `pnpm dev:real` and Claude Sonnet 5.6, the user takes issue 2 to a pull request, with one comment on the preview. Then issue 4 gets a limit of $0.30, to see a real model stopped. Issue 1 stays open, because later stages need its bug. Estimated at $0.55.
  - `pnpm try:compare` runs issues 3, 5, 6 and 9 with Claude Haiku 5.5, each twice with lookup and twice without. Issue 9 needs a library that is recent and little known. The brief, the code and the limit of $0.40 a run stay the same. It opens no pull requests, so the one for issue 2 is not merged before this is done. Estimated at $0.85.
  - It stops after a lookup that goes over its limit, or whose cost is not known. So all of task 15 can cost about $9.50 at worst ([decision 27](../decisions/0027-web-reader.md)).
  - Done for $0.64: two issues became pull requests, a run stopped at its limit, and a search of an agent's sandbox got to the end and found no real key. A comment on the preview reached the agent, which did what it said. No agent in the comparison looked anything up, so nobody needs to approve single lookups now ([results](../results/stage-1.md)).
  - It took a third run, because in the first two the agents were done before their sandboxes had been searched. A sandbox now waits for that ([decision 33](../decisions/0033-real-program.md)).
  - Spends tokens: agreed as above. Ask again before each paid run.

- [ ] **16. Provider trial.** Run the same small job on Vercel Sandbox and E2B, comparing the points listed in the [design](../design.md#stages).
  - Needs: 15b
  - Done when: a new decision file names the choice, with the measurements behind it.
  - May cost money: agreed on January 2, 2027, at $0. If a host asks for a payment, the trial stops until the user decides.
  - `pnpm try:hosts` does the job five times on each host, from a codespace: start from the agent's image, put in the sample app with a change from task 15, install, check, take a snapshot and check again from that. It uses no model.
  - Once on each, it also picks up a command from another process, adds a made-up key outside the sandbox and searches for it inside, tries hosts that are not listed, has our own proxy refuse a request, starts a database with Docker, and waits for a sandbox to end by itself.
  - Output that is lost when a command is picked up again counts as a failure, also if a file in the sandbox was complete. The trial reports that file too, so that the user can weigh it. If both hosts pass, the price of the paid plan and the code we would have to add decide. The real provider for the chosen host is a later task.

## What can run side by side

Work through tasks 1 to 4 one at a time, because everything else depends on them. After that, two sessions can run together:

| Harness | Interface and sample app |
| --- | --- |
| 5, then 6 | 7a, or 10 |
| 8, then 9a, then 9b | 7b, then 7c |
| 11a, 11b, 11c, 11d, with 13a, then 13b | 14, then 14b |

Tasks 12a to 12d, 15a, 15b and 16 are best done alone.

## First after stage 1

**Choosing a design before the build.** While the brief is being written, the harness offers a few clickable mockups built from the app's own pages. A person tries them, adjusts them with a few controls, and picks one, which joins the brief as its reference. It gets its own plan before stage 2 starts ([decision 13](../decisions/0013-live-run-view.md)).

## Checked before planning

These were confirmed in the published packages on December 30, 2026. Except where noted, they have not been tried in code.

- The Claude Agent SDK has a spending limit (`maxBudgetUsd`), `resume`, `interrupt()` and `streamInput()`. Its reported cost is an estimate, so the harness also needs its own record.
- The SDK reads `ANTHROPIC_BASE_URL`, which sends model calls through the proxy. Task 9a tried this with version 0.3.358 and a pretend model API.
- DBOS has a Postgres data source with `runTransaction`. Task 3 proved that our tables and events can share that transaction ([decision 9](../decisions/0009-database-and-event-log.md)).
- Docker containers run in Claude Code's cloud sessions once `dockerd` is started, so tasks 8 and 9 can be built there.
