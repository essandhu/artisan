# Decisions

Each file records one choice that later work depends on. To change one, add a new file that replaces it and link the two.

| # | Decision |
| --- | --- |
| [1](0001-fresh-build.md) | Build fresh in TypeScript on Postgres |
| [2](0002-agent-splits-work.md) | An agent divides the work, and code enforces the limits |
| [3](0003-flexible-input.md) | Accept flexible input instead of generating mockups (partly replaced by 13) |
| [4](0004-harness-runs-checks.md) | The harness runs every check |
| [5](0005-measure-from-real-use.md) | Measure the harness from real use |
| [6](0006-low-cost-development.md) | Keep development nearly free |
| [7](0007-workspace-tooling.md) | Run TypeScript source directly, with one set of checks |
| [8](0008-events-and-run-states.md) | Change a run's state only through events |
| [9](0009-database-and-event-log.md) | Write state and events with one function, in plain SQL |
| [10](0010-fakes-and-recordings.md) | Test every sandbox with one suite, and record runs as two streams |
| [11](0011-run-workflow-and-budgets.md) | Give each stretch of work its own workflow, and reserve all the money that is left |
| [12](0012-api-and-secret-removal.md) | Serve commands and events over plain HTTP, and remove secrets where text is stored |
| [13](0013-live-run-view.md) | Build the live view on one run source, and show a design before the build |
| [14](0014-docker-sandbox.md) | Run each Docker sandbox without a network, and watch its commands from inside as root |
| [15](0015-agent-text.md) | Store what agents write line by line, with a place among the events |
| [16](0016-egress-proxy.md) | Run the egress proxy in the harness, and pass connections to it out of a sandbox without a network |
| [17](0017-live-run-from-the-api.md) | Read a live run with `fetch`, and let hidden pages go |
| [18](0018-app-preview.md) | Show the app through a gate of its own, and run it only while someone looks |
| [19](0019-model-use.md) | Count model use in the egress proxy, and allow only requests whose cost is known (partly replaced by 22) |
| [20](0020-claude-api-sign-in.md) | Reach the Claude API with short-lived tokens where possible |
| [21](0021-web-lookup.md) | Keep the web away from the agent, and let a separate reader look things up |
| [22](0022-attempt-limits.md) | Refuse a request to the model unless the most it could cost fits in the attempt's limit |
| [23](0023-code-transfer.md) | Keep a bare copy of each repo in the harness, and make commits from plain files |
| [24](0024-integrator.md) | Push checked work to a branch of its own through a GitHub App, and never by force |
| [25](0025-claude-agent.md) | Run the Claude agent as one command in its sandbox, and keep its transcript outside |
| [26](0026-preview-comments.md) | Pick an element through a script in the app's page, and pass what the page says on as data |
| [27](0027-web-reader.md) | Let Claude's own web tools do the looking up, in a request that holds only the question |
| [28](0028-brief-drafting.md) | Draft a brief with one request that sees only its sources, and let the harness say where each item is from |
| [29](0029-images-files-and-issues.md) | Keep what a run was given, take its kind from its content, and mark what nobody could check |
| [30](0030-brief-screens.md) | Show the brief on the run's own page, and change one item at a time |
| [31](0031-repo-settings.md) | Save all settings of a repo at once, merge what two people changed, and keep what is typed in memory |
| [32](0032-parallel-check.md) | Run GitHub's check in parallel, with one result that cannot be skipped |
| [33](0033-real-program.md) | Start everything real with one command, and search each agent's sandbox from outside |
| [34](0034-compare-lookup.md) | Compare runs with and without web lookup one after the other, and judge the changes blind |

New files use the next number and these headings: Choice, Why, Rejected, Revisit when.
