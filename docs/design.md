# Artisan: design doc

This is the working copy that sessions build from. Change it in the same pull request as the code it describes.

## Summary

Artisan is a cloud harness that turns a brief into a pull request by running coding agents in isolated sandboxes. It opens that pull request only after running the checks itself. A planning agent decides how to divide the work, and the harness checks and records each choice.

It is built for personal use first, then for one trusted team sharing a deployment. Its purpose is to build and show skill in harness engineering, with a visual interface as a main part of the work. "Artisan" is a working title.

| Decision | Choice | Reason |
| --- | --- | --- |
| Starting point | Fresh build, borrowing ideas from [Open-Inspect](https://github.com/ColeMurray/background-agents) | The orchestrator is the part worth designing |
| Stack | TypeScript, Postgres, Next.js | One language and one set of event types from sandbox to screen |
| Durable workflows | DBOS on the same Postgres | Resumes after a crash without a separate workflow server |
| Agent | Claude Agent SDK, behind our own interface | Gets a full run working early, and other agents can be added |
| Sandbox | Local Docker for development, then Vercel Sandbox or E2B, behind our own interface | Local runs have no hosting cost, and a short trial in stage 1 picks the host |
| Planning | A planning agent divides the work; ordinary code checks, runs and limits it | Runs can be resumed, inspected and capped |
| Quality | The harness runs every check | An agent's claim that tests pass is not evidence |
| Spending | Limits of $1 per run and $20 per month by default | Keeps early concepts and testing cheap, and both can be raised |

## Goals and non-goals

**Goals**

- Turn text, images, files or a GitHub issue into a verified pull request.
- Survive the loss of a sandbox or the server without losing finished work or repeating side effects.
- Let each repo define its own quality steps, including test-driven development (TDD), and enforce them.
- Run agents in parallel only when the work is independent, and explain each choice.
- Let several people watch, steer and review work on one repo without colliding.
- Show each of these through an interface people can act on, not only watch.

**Non-goals**

- Serving customers or teams that don't trust each other, or billing them.
- Building sandbox infrastructure, a code editor or a design editor.
- A general workflow builder with branches and custom logic.
- Merging to the main branch without a person's approval.

## How a run works

A run takes one brief through five phases. People approve at two points: the brief with its plan, and the final pull request. A repo can add more approvals.

1. **Brief.** The harness turns whatever was provided into an editable goal, constraints, references, acceptance criteria and open questions.
2. **Plan.** A planning agent reads the repo and proposes tasks, the files each will touch, and a cost and time estimate. A person edits and approves the plan, which can be revised as tasks finish.
3. **Build.** Each task gets its own sandbox and branch, and follows the repo's quality steps.
4. **Verify.** The harness runs the checks in a clean sandbox. A reviewing agent that did not write the code then compares the result with the brief.
5. **Merge.** Finished tasks join the run's branch one at a time, with checks repeated after each. The harness then opens one pull request.

**Example.** The brief asks for CSV export, a fix for a flaky login test and a date library upgrade. The test fix stands alone, but the export and the upgrade both change the date formatting code. The harness runs two agents: one fixes the test, and the other does the upgrade and then the export.

Four terms are used throughout:

- **Run:** everything from one brief to one pull request.
- **Task:** one piece of the plan, with its own branch.
- **Step:** one stage of a task's quality process, such as "write tests".
- **Attempt:** one try at a step, in one sandbox.

## Architecture

A sandbox can disappear at any time without losing a run, because state lives in the control plane. The control plane also holds the only credentials that can push code.

```mermaid
flowchart TB
  web["<b>Web app (Next.js)</b><br/>Brief editor, plan canvas, live run,<br/>replay, repo map, approvals"]
  subgraph cp["Control plane (long-running Node service)"]
    orch["<b>Orchestrator</b><br/>Runs steps, budgets, retries<br/>Resumes after a crash"]
    plan["<b>Plan service</b><br/>Runs the planning agent<br/>Flags overlap, logs choices"]
    integ["<b>Integrator</b><br/>Merges and opens the PR<br/>The only part that can push"]
    pg[("<b>Postgres</b><br/>Current state, event log<br/>and workflow progress")]
    obj[("<b>Object storage</b><br/>Transcripts, diffs, images")]
  end
  subgraph sb["Agent sandbox, one per task"]
    runner["<b>Agent runner</b><br/>Works on one step<br/>No real keys, cannot push"]
    repo["<b>Repo and tools</b><br/>Branch, tests, app preview<br/>Starts from a snapshot"]
  end
  check["<b>Check sandbox, clean each time</b><br/>Runs the checks defined on the main branch<br/>Its result is the only one that counts"]
  proxy["<b>Egress proxy</b><br/>Allows listed hosts only<br/>Adds keys to matching requests"]
  out["<b>Outside services</b><br/>Model API, package registry<br/>GitHub, read only"]
  web <-->|commands down, live events up| cp
  cp <-->|start, steer and stop down, events and file activity up| sb
  sb -->|committed changes only| check
  sb --> proxy --> out
```

The control plane is a long-running service, separate from the Next.js app, because runs last longer than a web request. Every action also works through its API, so a run never depends on the web app being open.

## Interfaces

Three interfaces keep outside choices replaceable: where code runs, which agent runs, and where input comes from. Each has a fake version for tests, so most of the system can be built without paying for sandboxes or tokens. The full types are in `packages/core`.

### Sandbox provider

```ts
interface SandboxProvider {
  create(spec: SandboxSpec): Promise<SandboxRef>;
  exec(ref: SandboxRef, command: Command): Promise<ExecRef>;
  // Reattaches to a command after a server restart. The last chunk is always its exit.
  output(ref: ExecRef, afterByte: number): AsyncIterable<OutputChunk>;
  kill(ref: ExecRef): Promise<void>; // stops one command, keeps the sandbox
  readFile(ref: SandboxRef, path: string, maxBytes: number): Promise<Uint8Array>;
  writeFiles(ref: SandboxRef, files: FileInput[]): Promise<void>;
  snapshot(ref: SandboxRef): Promise<SnapshotRef>;
  preview(ref: SandboxRef, port: number): Promise<PreviewUrl>;
  destroy(ref: SandboxRef): Promise<void>;
}

interface SandboxSpec {
  idempotencyKey: string; // a retried create returns the same sandbox
  source: SnapshotRef | ImageRef;
  resources: { cpus: number; memoryGb: number };
  network: { allowedHosts: string[]; injectedCredentials: CredentialRef[] };
  maxMinutes: number;
}

interface Command {
  idempotencyKey: string; // a retried exec returns the same command
  argv: string[];
  cwd?: string;
  env?: Record<string, string>;
  maxSeconds: number;
}
```

Errors are typed, because a lost sandbox and an unavailable provider need different responses. Once a sandbox is gone, every call that uses it fails as lost, except `destroy`.

One shared test suite sets the rules for every provider, including the in-memory fake ([decision 10](decisions/0010-fakes-and-recordings.md)).

The first provider runs Docker containers on the developer's own machine ([decision 14](decisions/0014-docker-sandbox.md)). They have no network. A program in the sandbox passes connections to the egress proxy, which runs in the harness and stands in for hosted egress control ([decision 16](decisions/0016-egress-proxy.md)). Hosted providers follow for the stage 1 trial, demos and team use.

### Agent runner

```ts
interface AgentRunner {
  start(work: AgentWork, sandbox: SandboxRef): Promise<AgentRef>;
  find(idempotencyKey: string, sandbox: SandboxRef): Promise<AgentRef | null>;
  events(ref: AgentRef, afterSeq: number): AsyncIterable<AgentEvent>;
  steer(ref: AgentRef, message: SteerMessage): Promise<void>;
  stop(ref: AgentRef, reason: StopReason): Promise<void>;
}

interface AgentWork {
  idempotencyKey: string; // a retried start returns the same agent
  model: string;
  role: "brief-writer" | "planner" | "test-author" | "implementer" | "reviewer";
  instructions: string;
  acceptanceCriteria: Criterion[];
  references: ArtifactRef[];
  editablePaths: string[];
  resumeFrom?: TranscriptRef;
  limits: { microUsd: number; minutes: number };
}
```

The agent's own events come from inside the sandbox, so the control plane checks each one and then writes the matching run event itself. Each steering message has an id, so a retry cannot deliver it twice. Its text comes in pieces that may split a word, and only an action or its end ends a text. An agent that fails says why, with a code that [recovery](#recovery) depends on and a message for people.

The Claude Agent SDK is the first real runner. It runs inside the sandbox as one command, whose output the harness turns into events. Its transcript is kept with the run, and only a later agent of the same run can go on from it ([decision 25](decisions/0025-claude-agent.md)). A fake runner replays recorded runs at normal or full speed, so tests use no tokens. A recording holds the run's event log and each agent's own events. A custom agent loop could later sit behind the same interface and be compared with it.

If the repo's settings list sites to look at, and allow at least one question for each attempt, the agent also has a tool to ask a question about the world outside the repo. The question goes to the egress proxy. The harness checks it, and a `WebReader` that gets only the question and the sites answers it with its sources ([decision 27](decisions/0027-web-reader.md)). The question and the answer are events of the run, so the live run shows them.

### Input source

```ts
type RunInput = // later: figma, sketch, linear
  | { kind: "text"; text: string }
  | { kind: "image" | "file"; artifact: ArtifactRef }
  | { kind: "github-issue"; repo: string; number: number };

interface InputSource<K extends RunInput["kind"]> {
  kind: K;
  load(input: Extract<RunInput, { kind: K }>): Promise<BriefMaterial[]>;
}
```

Every source produces the same brief material, marked with where it came from. Only text the person typed is trusted, and everything else is marked as outside data. Each item of a brief shows which source it quotes, if the harness finds the quoted words there. What is said to be from an image or a PDF is marked as unchecked, because the harness cannot read those. Otherwise an item is marked as a suggestion, or as edited by a person. Adding Figma later means writing one more source, with no change to planning.

Images and files are uploaded before the run is created, which then keeps them. An issue must be from the run's own repo. It is fetched once, with each comment as a source of its own, and kept as well. The agent finds the images and files in its sandbox, outside the repo ([decision 29](decisions/0029-images-files-and-issues.md)).

### Code transfer

`CodeTransfer` puts a repo into a sandbox at a given commit, and saves an agent's work outside the sandbox as a new one. It also lists the files that changed, and the harness records each as an event. The real version is `GitCode` in the control plane, and most tests use a fake ([decision 23](decisions/0023-code-transfer.md)).

`Integrator` pushes work that passed its check to the run's own branch, and opens the pull request. Both look for the result of an earlier try first. The real version is `GitHubIntegrator` in the control plane ([decision 24](decisions/0024-integrator.md)).

The harness downloads a repo into a copy of its own, without checked-out files, and sends the sandbox what it needs. After an attempt it takes the names and content of the changed files, whether the agent committed them or not, and makes one commit from them. The agent's own commits stay in its sandbox. A copy is deleted once no unfinished run needs it.

## Data model and event log

Tables hold the current state, and an append-only event log records how it got there. Both are written in one transaction, so the live view and the stored state cannot disagree.

| Record | What it holds |
| --- | --- |
| User, Repo | GitHub identity; repo settings, sandbox snapshot, spending limit |
| Brief | Versioned goal, constraints, references, acceptance criteria |
| Run | Owner, brief version, plan version, status, budget, spend |
| Plan, Task | Versioned task graph; predicted files, estimate, branch, status |
| Step, Attempt | Quality step status; sandbox, agent, transcript, cost, outcome |
| Check result | Command, commit, exit code, parsed test report, log |
| Decision | Options considered, reason, guardrail warnings, estimate, actual |
| File activity | Task or person, path, read or write, time |
| Comment | Author, target (task, diff line or preview element), status |
| Failure case | Brief, repo commit, what went wrong, expected result, part of the harness it tests |

```ts
interface RunEvent {
  runId: string;
  seq: number;         // increases by one within a run
  at: string;
  actor: { kind: "user" | "agent" | "system"; id: string };
  taskId?: string;
  attemptId?: string;
  type: string;        // e.g. "attempt.started", "check.finished", "file.changed"
  version: number;     // version of this event type's payload
  payload: unknown;    // validated against a shared schema for `type`
}
```

Stage 1 has 30 event types, defined with their schemas in `packages/core/src/events.ts`. An event with a missing, unknown or invalid field is rejected.

Stage 1 has tables for repo, run, brief, task, attempt, check result, event, monthly limit, upload, artifact, applied command, agent text, model request and model refusal, in `packages/db/migrations`. The other records arrive with the features that need them.

- **One way to write:** `recordRunEvent` in `packages/db` locks the run, applies the event, updates the tables and adds the event to the log. The caller's transaction commits all of it or none.
- **Order:** the lock makes writers to one run take turns, so `seq` has no gaps or repeats and times follow the same order.
- **Fixed history:** the database refuses to change or delete an event or a brief version. Editing a brief adds a version, and an approval or edit based on an older version is refused.
- **State changes:** only an event can change a run's state, through `applyRunEvent` in `packages/core`. A replay therefore always reaches the stored state.
- **Authority:** each type names who may record it. Approving, editing, steering, resuming, stopping and raising limits need a user, so hidden instructions cannot approve a run.
- **Money:** amounts are whole millionths of a dollar. An attempt's cost is recorded as a running total, so a repeated report cannot count twice. The egress proxy measures each request to a model as well, in a table of its own ([decision 19](decisions/0019-model-use.md)).
- **Live updates:** the browser streams a run's events from the first one and builds the current state from them. After a dropped connection it asks for what it missed, by the id of the last thing it has. Until it is connected again, the page says that it may be out of date. A page that nobody can see closes its stream, because browsers allow only a few.
- **Replay:** the timeline applies the same events in order, so a recorded run plays in the browser with no backend.
- **Agent text:** streamed words are grouped into short chunks of whole lines, and stored apart from the main log. Each has a fixed place among the events ([decision 15](decisions/0015-agent-text.md)). Full transcripts go to object storage.
- **Privacy:** known secret patterns, and the exact keys that the harness holds, are removed before anything is stored, inside the functions that store it. What DBOS keeps is cleaned before it gets there. Secrets in an image or a PDF cannot be found, so they stay.

### API

The control plane serves its commands and events over HTTP, on localhost only until there is sign-in ([decision 12](decisions/0012-api-and-secret-removal.md)).

| Request | What it does |
| --- | --- |
| `POST /uploads?name=` | Keeps an image or a file for a day, and returns the input to create a run with |
| `GET /repos` | Lists the repos that a run can start in, with where their agents may look things up |
| `POST /repos` | Adds a repo with its settings, and returns its id |
| `GET /repos/{id}` | Gives a repo with all its settings and their version. Its id holds a slash, which is encoded |
| `POST /repos/{id}` | Changes all settings of a repo, and names the version it replaces |
| `GET /runs?limit=&before=` | Lists the newest runs, or those before a run, with what each is doing and has spent |
| `POST /runs` | Creates a run, and starts drafting its brief |
| `GET /runs/{id}/uploads/{upload}` | Gives back an image or a file that the run was given |
| `GET /runs/{id}/brief` | Gives the newest version of the brief |
| `POST /runs/{id}/brief` | Saves the next version, and names the one it replaces |
| `POST /runs/{id}/approve` | Approves the brief version seen, with limits |
| `POST /runs/{id}/messages` | Steers the run with a message, which can name an element of the preview |
| `POST /runs/{id}/pause`, `/resume`, `/stop` | Asks the run to pause, resume or stop |
| `POST /runs/{id}/limits` | Changes the run's limits |
| `GET /month-limit` | Says what all runs together have spent this month, and may spend |
| `POST /month-limit` | Changes the limit for all runs together |
| `GET /runs/{id}/events` | Streams events, and what agents write, after the last id seen. Ends when the run is over |

Each command carries an `Idempotency-Key` header, so sending it again after a lost answer is safe. A refusal has a code for the web app and a message for people.

## Run lifecycle, recovery and budgets

A run always ends in a pull request, a deliberate stop, or a pause that says what it needs. There is no "failed" state: an unexpected error pauses the run with a reason.

```mermaid
stateDiagram-v2
  direction LR
  drafting: Drafting
  approval: Waiting for approval
  running: Running
  checking: Checking
  paused: Paused
  stopped: Stopped
  pr: Pull request open
  [*] --> drafting
  drafting --> approval
  approval --> running: approved
  running --> checking
  checking --> running: a check fails
  checking --> pr: all pass
  drafting --> paused
  running --> paused
  checking --> paused
  paused --> drafting
  paused --> running
  paused --> checking
  drafting --> stopped
  approval --> stopped
  running --> stopped
  checking --> stopped
  paused --> stopped
```

| From | To | Event |
| --- | --- | --- |
| (new) | Drafting | `run.created` |
| Drafting | Waiting for approval | `run.brief_ready` |
| Waiting for approval | Running | `run.approved` |
| Running | Checking | `run.checks_started` |
| Checking | Running | `run.sent_back` |
| Checking | Pull request open | `run.pull_request_opened` |
| Drafting, Running, Checking | Paused | `run.paused` |
| Paused | Drafting, Running or Checking | `run.resumed` |
| Every state except Pull request open | Stopped | `run.stopped` |

- **Waiting for approval:** in stage 1 a person approves the brief and its limits, and the harness creates one task. From stage 4 the same state also covers the plan.
- **Before approval:** only a brief-writer can start while the run is drafting, so no code is written until a person approves. It is one request to a model that sees only what the run was given. It has no tools and no sandbox, and does not see the repo ([decision 28](decisions/0028-brief-drafting.md)).
- **Pausing and stopping:** a person can stop a run in any state until its pull request opens, and pause it while it is drafting, running or checking. The run counts as paused or stopped only once its agent has stopped, so nothing is running or spending. Until then it shows the request, and no new attempt or check starts.
- **Late requests:** a stop replaces a pause. Either waits for the request that drafts a brief, because breaking it off could cost as much. A pause is dropped if that gives a brief. Once the harness has begun pushing the branch, it finishes opening the pull request ([decision 24](decisions/0024-integrator.md)).
- **Resuming:** a run returns to the state it paused in. A run paused while checking can also go back to running, so the agent can fix a failure or act on a message. If a message is waiting, it goes back to running unless the person says otherwise, because a check would show the message to nobody.
- **Failed checks:** the run goes back to running with the failure attached. When a check has failed three times since a person last stepped in, the run pauses instead.
- **Agents that will not stop:** after 30 seconds the harness takes up to 10 more to read what the agent left, or longer if the connection to it fails, then destroys the sandbox. If it cannot confirm that the sandbox is gone, it keeps trying, and the run goes on showing the request.
- **Late messages:** a message that arrives after the agent has finished goes to a new agent before the checks, as part of its instructions.
- **Work that cannot be pushed:** the run pauses and says what a person has to do, for example when someone else changed its branch or when the work edits a GitHub Actions file. Resuming goes on with the push, without a new check.
- **Agents that change nothing:** work saved earlier is checked again, because a check can fail for a reason that needs no change. With no work at all, the run pauses.

Stopped and Pull request open are final in stage 1. Later, review comments on the pull request can start a follow-up task in the same run.

### Recovery

Work is saved at the end of every step and every five minutes during long ones. Each save holds the branch's commits and the agent's transcript, stored outside the sandbox.

| Failure | How it is noticed | What the harness does |
| --- | --- | --- |
| Server restarts | The workflow is unfinished in Postgres | Resumes after the last finished step and reattaches to running commands |
| Server restarts with changed workflow code | The workflow's version differs | Ends the agent, saves its work and pauses the run, because the saved steps may not match the new code |
| Sandbox dies | No heartbeat for 60 seconds | Starts a new sandbox from the last save and resumes the transcript |
| Transcript won't resume | The attempt fails with `resume_failed` | Starts a fresh agent with a written handoff of what is done and left |
| Agent is stuck | The same check fails three times, or 10 minutes pass with no file change or finished command | Pauses the task and asks a person |
| Model API is down | Attempts fail with `model_unavailable` | Retries with growing delays, then pauses the run after 10 minutes |

Any action with an outside effect carries a unique key: creating a sandbox, pushing a branch or opening a pull request. A retry finds the earlier result instead of repeating it.

In stage 1 the harness saves work only when an attempt ends, and pauses the run where the table says it retries or starts a new sandbox. The rest arrives in stage 2.

The times and limits above are starting values to tune during stage 2.

### Budgets

Every run has limits on money, time and number of sandboxes. The defaults are $1, 60 minutes and 8 sandboxes per run, and $20 per calendar month (UTC) across all runs, including tests of the harness itself. Reaching the monthly limit blocks new runs until someone raises it, above the list of runs or where a run is paused at it. The orchestrator reserves an attempt's budget before starting it, so parallel tasks cannot overspend together. Drafting the brief is an attempt too, so its cost is reserved and counted the same way. But it is a single request, so it reserves only the most that one can cost, which is about $0.02 on Haiku and $0.35 on Sonnet ([decision 28](decisions/0028-brief-drafting.md)). It warns at 80% and starts nothing new once the remaining budget is reserved. Any attempt that reaches its own limit saves and stops.

In stage 1 a run has one task, so an attempt at it reserves all that is left of the run's limit, or of the month's if that is less. What it does not spend is released when it ends. Minutes count agents and checks at work, not drafting the brief, setup, time when the server was down, or time spent waiting for a person. A sandbox ends 30 minutes after the time that its agent was given, whatever that went on. So an agent also stops, and its work is saved, ten minutes before its sandbox ends. The egress proxy refuses a request whose highest possible cost does not fit in what the attempt has left, and the agent is then stopped. So an attempt never passes its limit, and ends with a little of it unused ([decision 22](decisions/0022-attempt-limits.md)). Budgets count what the proxy measured, even if an agent reports nothing. A request that never ended counts as the most it could have cost.

Looking something up counts against the attempt too. It holds $0.15 while it is under way, and is refused if that does not fit, without stopping the agent. That amount is a guess and not a proven maximum, so a lookup is the one thing that could take an attempt past its limit. In theory that could be by about $5.50. Only one runs at a time for each run. Nothing more is looked up after one that went over, or whose cost is not known. The web app warns of this where a run is approved, under Usage and in the repo's settings ([decision 27](decisions/0027-web-reader.md)).

### Models and cost

Tests of the harness's own mechanics use Claude Haiku 5.5, and real planning and coding start with Claude Sonnet 5.6.

Measured on January 2, 2027, on small features of a small app ([results](results/stage-1.md)):

| Model and work | Runs | Requests | Tokens: cache read, cache written, output | Cost |
| --- | --- | --- | --- | --- |
| Claude Sonnet 5.6, search in the list | 1 | 4 | 37,000, 23,000, 3,000 | $0.09 |
| Claude Sonnet 5.6, tags and a filter for them | 1 | 7 | 92,000, 33,000, 8,700 | $0.18 |
| Claude Haiku 5.5, mean | 16 | 19 | 521,000, 37,000, 13,600 | $0.017 |

A brief from a short issue costs less than $0.001 on Haiku. The first two real lookups cost $0.013 and $0.014, with one search each, and $0.03 is still what the web app says to expect. Long tasks have not been measured. One of 40 steps is estimated at about $0.05 on Haiku and $0.80 on Sonnet, from 60,000 cached tokens read per step, 100,000 tokens written to the cache and 30,000 tokens of output. These numbers are not kept up to date, because prices and models change. Each run shows its own cost.

The $1 default suits small work, and a run with several Sonnet tasks will need a higher limit, set when its plan is approved. Even one Sonnet task can need $1.50, because its last request has to fit in full.

## Quality steps

Each repo describes its quality process in one file, and the harness enforces it. The web app edits the same file visually. Steps run in order, and there are four types:

- **Agent:** a role with instructions and the paths it may edit.
- **Command:** a shell command that must pass, or must fail.
- **Review:** a separate agent compares the work with the brief.
- **Approval:** a person decides.

| Preset | Steps | Suits |
| --- | --- | --- |
| Quick fix | Code, checks | Small, low-risk changes |
| Standard | Code with tests, checks, review | Most work |
| TDD | Tests, confirm failure, approve and lock, code, checks, review | New behavior with clear criteria |

### How TDD is enforced

```mermaid
flowchart LR
  tests[Write tests] --> fail[Confirm they fail] --> lock[Approve and lock] --> code[Write code] --> checks[Run all checks] --> review[Review] --> ready[Ready to merge]
  code -->|a test looks wrong| lock
  checks -->|fail: retry| code
  review -->|fail: up to twice| code
```

- **Failing for the right reason:** the new tests must run and fail on an assertion, or because the feature doesn't exist yet. A syntax error, a broken setup or a failure in an existing test doesn't count. This needs a machine-readable test report; without one, a person confirms.
- **Locked means locked:** checks run against the approved copy of the tests, so an agent's edits to them have no effect and are flagged.
- **Disagreement goes to a person:** the coding agent can dispute a test but cannot change it. A failed review also returns to coding, up to twice, before a person decides.

### Rules for every workflow

1. The harness reads the workflow from the main branch, so an agent cannot weaken its own checks on its branch. If a repo has no workflow file, the harness suggests one and a person approves it.
2. Checks run in a clean sandbox from committed code.
3. Deleted tests, newly skipped tests and changes to the workflow file are always shown to a person.
4. A blocking review comment must cite a failing command or a specific line. After two rounds, a person decides.
5. Anyone on the team can override a failed check. Their name and reason stay with the run and appear in the pull request.

### Example file

```yaml
# .harness/workflow.yml
version: 1
default: standard
workflows:
  tdd:
    - id: tests
      type: agent
      role: test-author
      editable: ["**/*.test.ts"]
    - id: confirm-failure
      type: command
      run: pnpm test --reporter=junit
      expect: new-tests-fail
    - id: lock
      type: approval
      locks: tests
    - id: code
      type: agent
      role: implementer
    - id: checks
      type: command
      run: pnpm test && pnpm lint && pnpm typecheck
      expect: pass
      on_failure: { return_to: code, max_attempts: 3 }
    - id: review
      type: review
      on_failure: { return_to: code, max_attempts: 2 }
```

## Adaptive planning and merging

A planning agent decides how to divide the work, and the harness checks that decision before anything runs. Cursor, Devin and Codex also leave the split to an agent. One agent stays the default, because published studies often find parallel agents doing worse on shared code.

| Strategy | Suits |
| --- | --- |
| One agent | Tasks that share files, depend on each other, or are small |
| Split | Tasks with no dependency, separate files, and enough work each to cover setup |
| Compete | A task where a person asks for several attempts, or a hard task with strong tests to judge it by |

### How the choice is made

1. The planning agent reads the repo and proposes tasks, a strategy with its reason, and the files each task is likely to change.
2. The harness adds files that directly import those, plus known shared files such as lockfiles, database schemas and route lists.
3. If parallel tasks overlap, the harness flags it. The planning agent must put them in sequence or explain why not. Budget and sandbox limits cannot be argued with.
4. The plan shows the choice, its reason, its estimate and any warnings. A person can change it before approving.

### Re-planning

When a task finishes, the planning agent sees the result and can reorder, split, combine or drop tasks that have not started. Changes within the approved goal and budget apply at once and appear on the plan canvas. A new goal or a larger budget needs approval.

### When the prediction is wrong

Sandboxes report the files they actually change. If two running tasks start to touch the same file, the harness warns people and pauses the task that started later. That task continues from the merged result of the first. Predicted and actual files are both kept, so prediction accuracy can be measured.

### Merging

- Finished tasks join the run's branch one at a time, with full checks after each.
- On a conflict, the agent that wrote the later task resolves it, because it already knows the code. It gets the other task's goal and changes, and one attempt. After that, a person decides.
- The integrator is ordinary code, not an agent. It runs checks, merges and pushes. Cursor dropped a separate integrator role after it became a bottleneck.
- Runs that are ready for the main branch wait in one queue per repo. Each is checked again on top of the latest main before its pull request is marked ready.
- The harness never pushes to main. If the repo has GitHub's merge queue turned on, that queue does the final merge.

## Team use and the visual interface

Every view answers one question and offers an action. Diffs, logs and prompts stay as text, one click from the graphic they belong to.

| View | Question | Main actions | Stage |
| --- | --- | --- | --- |
| Live run and app preview | What is happening now? | Steer, pause, stop, comment on the preview | 1 |
| Design choice | Which of these should be built? | Try, adjust, pick | After 1 |
| Timeline and replay | What happened, and when? | Scrub, jump to a failure | 2 |
| Step editor | What must pass before this is done? | Reorder steps, open the evidence | 3 |
| Plan canvas | How is the work split, and why? | Merge, split, reorder, approve | 4 |
| Repo map | Who is working where? | Open the task behind a file, resolve an overlap | 5 |

The repo map links four things: an element on screen, the file that renders it, the task changing that file, and the person or agent responsible. It is for seeing and navigating work, not for editing files.

### Starting a run

The first page takes what should be built: words, images, files and issues of the chosen repo. It also takes the budget and the time. The brief is then drafted on the run's own page, which stays the same page from the first draft to the pull request ([decision 30](decisions/0030-brief-screens.md)).

The brief is the first tab of the live view until the work begins. Each item shows where it is from: words that were found in a source, an image or a PDF that could not be checked, a suggestion by Claude, or the person. What the run was given stands beside it in the activity list. Changing an item saves a new version at once. The panel that asks for approval also asks for the budget and the time, and holds back while a change is open.

Every page has the same links at the top, so none is a dead end. What someone typed or added is still there when they come back from another page.

### Repos and the list of runs

A repo is added with its name on GitHub and its settings: the command that checks the work, how to start its app, the hosts that agents may reach, its main branch, and what agents may look up. All settings are on one page and are saved together. If someone else saved first, their changes show beside the person's own, and nothing is lost ([decision 31](decisions/0031-repo-settings.md)).

The list of runs shows the newest first, and marks those that wait for a person. Above it is what the month has cost, with its limit.

### Live run

The live run view answers its question three times, each with more detail:

- **A headline** says what the run is doing, with the current action under it.
- **A chart** shows time from left to right, with one row each for the person, reading, editing, running commands and checks. Each phase is a column, and phases still to come are dashed. A sentence above it says the same in words.
- **An activity list** holds every step in order, beside tabs for the brief, the preview, the changed files and the checks.

When a run needs a person, one outlined panel says what for and offers the way on. Spending stays behind a Usage button until a limit stops the run, because a running total on every screen discourages people from doing more.

The screen gets everything from `buildRunView` in `apps/web`, which works out what to show from the run's events. It takes the run's state from `applyRunEvent`, the same function that the database uses. The events come through a `RunSource`, which also takes the commands. One source plays recordings, and another reads from the API ([decision 17](decisions/0017-live-run-from-the-api.md)).

The playback adds real events when a person pauses, stops or resumes, so a recording behaves as a live run would. It also keeps to the limits: no agent or check starts without room for it, and new limits apply from the next one. A recording holds only one course of events, so past its end nothing can continue, and the view says so.

The Preview tab shows the app in the agent's sandbox, which changes as the agent edits. The control plane starts the app when the view asks for it, and passes the page on through a gate, because an agent wrote it ([decision 18](decisions/0018-app-preview.md)).

A person can pick an element there and write what should change. The agent gets their words, and the element with its file and component as quoted data ([decision 26](decisions/0026-preview-comments.md)).

### Several people at once

- **Plans have versions.** Approving or editing names the version seen. If someone has changed it since, the harness rejects the action and shows the difference.
- **Anyone can steer, pause or stop a run,** and the event log records who did. Starting a run makes you its owner, who is asked first when it pauses.
- **Overlap warnings cross runs.** If two people's runs touch the same file, both see it before either is merged.
- **Presence is temporary.** Who is viewing what is shared live and never stored in the event log.
- **Preview comments attach to an element.** They keep its file and component, and go to the agent with the person's words as the instruction. A screenshot can be added later.

### Frontend choices

- React Flow draws the plan canvas, and a D3 treemap draws the repo map.
- Server-sent events carry live updates, and ordinary HTTP requests carry commands.
- Linking an element to its file uses what React keeps in development mode, so it covers React projects only at first.
- The app uses plain CSS modules and a few small components of its own. It is dark unless the person picks light.
- Every graphic has keyboard access, an equivalent list, and labels or icons as well as color.
- A recorded sample run is published as a public replay, with private content removed.

## Security

The harness treats everything inside a sandbox as untrusted, including the repo's code, its dependencies and the agent. People on the team are trusted. Local Docker isolates less strongly than a hosted sandbox, so it is only for repos you already trust.

| Threat | Control | What remains |
| --- | --- | --- |
| Code in the sandbox steals a key | Real keys stay in the harness; the egress proxy adds them to matching requests. Sandboxes for checks get none | Code can still spend through the proxy, up to the attempt's limit |
| Instructions hidden in an issue or file mislead the agent | Outside content is marked as data, people approve the brief, and the agent has little authority | An agent can still be misled into writing bad code, so review matters |
| Repo content is sent elsewhere | Only listed hosts are reachable, by name and never by IP range. Each repo lists its own for its agents, and its checks do not get them. The agent has no web search. It can ask short questions, which a separate reader that cannot see the repo looks up ([decision 21](decisions/0021-web-lookup.md)) | An allowed host, such as a package registry, could still receive data, and a question can carry a little code to the search provider |
| A web page misleads the agent | Only the reader sees pages, by default only on sites that the repo lists. It never opens an address from a question, and has nothing to give away. Its answer is short and marked as data ([decision 27](decisions/0027-web-reader.md)) | An answer can still be wrong or harmful, so review matters |
| The agent weakens its own checks | Workflow comes from main; checks run in a clean sandbox against locked tests | Weak tests still pass weak code |
| Bad code reaches main | Only the integrator can push, and only to its own branches; main is protected on GitHub | A person can approve a bad change |
| Files from a sandbox attack the harness | They are only read as data and put in a commit, never written out as files or run. Paths and links that leave the repo, and too much at once, are refused ([decision 23](decisions/0023-code-transfer.md)) | A security bug in git itself, so keep git up to date |
| Pushed code runs in GitHub Actions before review | Work that changes a workflow or an action is not pushed ([decision 24](decisions/0024-integrator.md)) | Workflows also run scripts and tests that an agent can change, so those that run for `artisan/` branches should get no secrets that matter |
| A preview page attacks the web app | Each preview has a site of its own, a sandboxed frame, a link that ends with its sandbox, and rules that let the page connect only to its own app ([decision 18](decisions/0018-app-preview.md)). What it says about an element that a person picks is checked for its form and quoted as data | Anyone on this machine who holds a live link can open it until then. A page can name the wrong element or file |

- **GitHub access:** a GitHub App installed only on chosen repos. Sandboxes get no access, because the harness brings them the code. Downloads use a token that can only read, and reading an issue uses one that can only read issues. The integrator gets write access to code and pull requests, and not to GitHub Actions files ([decision 24](decisions/0024-integrator.md)).
- **Sign-in:** GitHub login with an allowlist of accounts.
- **Claude API:** short-lived tokens where possible, from a CLI sign-in on a person's own computer and from Workload Identity Federation once hosted ([decision 20](decisions/0020-claude-api-sign-in.md)). The harness uses the CLI sign-in, or an API key if one is set.
- **Test secrets:** a repo's tests may need values inside the sandbox. Only low-value test credentials belong there.
- **Snapshots:** taken only after credentials are confirmed absent, so a restored sandbox cannot bring one back.

## Measuring the harness

A project's quality comes from its own tests and reviews, which run every time and grow with the project. The measurements here are for whoever maintains the harness. They show whether a change to a prompt, model or guardrail made it worse, and whether its plans are any good.

| Layer | When | What it covers | Token cost |
| --- | --- | --- | --- |
| Replay with a fake agent | Every code change | Scheduling, recovery, merging and the interface, but not the model's judgment | None |
| Run records | Every real run | Estimated and actual cost, predicted and changed files, conflicts, times a person stepped in | None extra |
| Failure cases | After a related change, run by hand | A specific mistake the harness made before | Only the cases chosen |

People using the harness see the run records too: each finished run shows its estimate beside its actual cost.

### How the failure cases grow

- The set starts empty. When the harness makes a mistake, such as a bad split, a person saves it as a case from the run's page.
- Each case is labeled with the part it tests, so a change to the planner reruns only planner cases.
- A bad split is retested by running the planner alone, without building anything.
- A model can fail a case by chance, so a failure is run again before it counts as a regression.

Anthropic suggests 20–50 simple tasks drawn from real failures as a good start. The set should grow toward that through use.

### What this can show

Run records can show how often splits avoided conflicts and how close the estimates were. They cannot prove that splitting beats one agent. That needs a controlled comparison, which is outside this plan.

## Stages

Each stage ships one harness capability with the view that makes it usable. The harness is complete after stage 4, and stage 5 makes it a team tool.

| Stage | Harness | View | Done when |
| --- | --- | --- | --- |
| 1. One verified run | Brief from text, image, file or issue; one agent; checks; pull request; spending limit | Live run, app preview and comments on it | An issue in the sample app's repo becomes a pull request, an over-budget run stops, and no real key is found in the sandbox |
| 2. Recovery | Saves, resume, handoff to a fresh agent, replay tests | Timeline and replay | Killing the server and the sandbox at each step still ends in exactly one pull request |
| 3. Quality steps | Workflow file, three presets, clean checks, review | Step editor and evidence | A tampered test and a weakened workflow file are both caught |
| 4. Adaptive planning | Planning agent, guardrails, re-planning, merging, failure cases | Plan canvas | A plan that mixes independent and overlapping tasks is divided correctly, merges cleanly, and shows its estimate beside its actual cost |
| 5. Team use | Shared runs, overlap warnings, merge queue | Repo map and presence | Two people's overlapping runs are flagged before the second merges, and a stale approval is rejected |

Choosing a design before the build comes first after stage 1. The harness offers clickable mockups while the brief is written, and the one a person picks becomes the reference for the build ([decision 13](decisions/0013-live-run-view.md)).

Stage 1 starts with the fake agent on local Docker, then moves to a real model. It ends with a short trial of Vercel Sandbox and E2B. Both run the same small job and are compared on Docker support, session limits, snapshot restore time, credential injection, reattaching to a running command, and cost.

### Sample app

The harness works first on a small React app in its own repo, built for this purpose. It has a fast test suite, one planted bug, and a few planned features, some of which overlap on purpose. That is enough to exercise every stage cheaply.

The app is a reading list, in [artisan-sample-app](https://github.com/essandhu/artisan-sample-app). Its check command is `pnpm check`, and it needs no server or keys. Its [issues](https://github.com/essandhu/artisan-sample-app/issues) are the briefs:

| Issue | Expected to change | Overlaps |
| --- | --- | --- |
| [1. The planted bug](https://github.com/essandhu/artisan-sample-app/issues/1): a finished book stays finished after its pages read are corrected | Book rules | Slightly, with 2 to 4 |
| [2. Search](https://github.com/essandhu/artisan-sample-app/issues/2), [3. Sort order](https://github.com/essandhu/artisan-sample-app/issues/3), [4. Tags](https://github.com/essandhu/artisan-sample-app/issues/4) | Book rules, filter bar, app and styles. Sort order and tags also change storage, and tags change the add form and book row | Each other |
| [5. CSV export](https://github.com/essandhu/artisan-sample-app/issues/5) | A new file and one button | Slightly, in the app component |
| [6. Dark mode](https://github.com/essandhu/artisan-sample-app/issues/6) | Styles only | Slightly, in the styles |
| [9. Keyboard shortcuts](https://github.com/essandhu/artisan-sample-app/issues/9), with a library that came out recently | A new dependency, the filter bar and the app component | Slightly, with 2 to 5 |

The app's own repo does not say that the bug was planted or which issues overlap, because agents read that repo and would be given the answer.

**Later:** Figma input, an embedded sketchpad, Linear and Slack triggers, a custom agent loop, and roles and invitations.

## Risks and open questions

### Risks

- **The interface outgrows the harness.** Each view ships only with the capability behind it.
- **The planning agent splits work badly.** Guardrails flag overlaps, a person approves the plan, and mistakes become failure cases.
- **Splitting rarely helps.** One agent stays the default, and run records show how often a split paid off.
- **File predictions are poor.** Overlap is also checked while tasks run, and accuracy is measured from the first plan.
- **Costs climb.** Development uses local Docker, replayed runs and a cheap model, under fixed run and monthly limits.
- **A provider changes or disappoints.** Sandboxes, agents and input sources sit behind interfaces.

### Open questions

- [ ] Vercel Sandbox or E2B? The stage 1 trial decides.
- [ ] What limit does a real coding run need? Stage 1 measures it.
- [ ] Where does the control plane run once it leaves the developer's machine? It needs a host that allows long-running Node services.
- [ ] Is "Artisan" the final name? Laravel's command-line tool has the same name, which could cause confusion.

## Sources

Open-Inspect's and Codex's repos were read directly. Cursor's post and Anthropic's post on evals were read as copies on GitHub, and Cognition's as a third-party summary. Model prices come from a reference dated December 10, 2026. The rest were read as search excerpts, so confirm them before quoting or relying on details.

- [Open-Inspect](https://github.com/ColeMurray/background-agents): the closest open-source system, and its security limits
- [Codex](https://github.com/openai/codex): instructions for when an agent should delegate, and keeping edited files separate
- [Cursor on scaling agents](https://cursor.com/blog/scaling-agents): planners, workers and a judge, and dropping the integrator role
- [Cognition on multi-agent systems](https://cognition.com/blog/multi-agents-working): a manager with child agents, and reviewers with fresh context
- [Anthropic on evals](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents): starting small and drawing cases from real failures
- [Harness design for long-running apps](https://www.anthropic.com/engineering/harness-design-long-running-apps): separate evaluators and handoffs to fresh agents
- [Agent SDK hosting](https://code.claude.com/docs/en/agent-sdk/hosting) and [secure deployment](https://code.claude.com/docs/en/agent-sdk/secure-deployment): transcript storage and keeping keys outside the sandbox
- [Coordination in shared codebases](https://arxiv.org/pdf/2611.00314) and [Codacy's review of agent swarms](https://blog.codacy.com/are-agent-swarms-worth-it/): one agent compared with several
- [Vercel Sandbox firewall](https://vercel.com/docs/sandbox/concepts/firewall) and [E2B secrets](https://docs.e2b.dev/secrets): adding credentials outside the sandbox; E2B's was described as a private beta
- [DBOS Transact for TypeScript](https://github.com/dbos-inc/dbos-transact-ts): durable workflows and queues on Postgres
- [Claude pricing](https://platform.claude.com/docs/en/about-claude/pricing): basis for the cost estimates
