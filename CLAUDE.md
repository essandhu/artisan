# Artisan

A harness that turns a brief into a verified pull request by running coding agents in isolated sandboxes.

The workspace and its checks are in place. The features are being built in stage 1.

## Commands

Needs Node 22.18 or later, pnpm and Docker.

| Command | What it does |
| --- | --- |
| `pnpm install` | Install dependencies |
| `pnpm --filter @artisan/web exec playwright install chromium-headless-shell` | Install the browser that the web app's tests use. Needed once, and after a Playwright upgrade |
| `pnpm db:up` | Start Postgres and wait until it is ready. Run this before the tests |
| `pnpm db:migrate` | Apply new migrations to the local database. Tests do not need it, because they create their own databases |
| `pnpm dev` | Start the web app on http://localhost:3000, where runs start and recorded runs play. Starting one needs a control plane, such as `pnpm dev:fake` |
| `pnpm dev:fake` | Start the control plane with a fake agent, which spends nothing, and print the address of a run to approve. Needs `pnpm db:up`, and `pnpm dev` in another terminal |
| `pnpm dev:real` | Start the control plane with real agents on Claude Sonnet 5.6, which open real pull requests in the sample app. Spends up to $2 a month until someone raises that, and others can see the pull requests, so ask first. Needs `pnpm dev` in another terminal, and what `pnpm try:agent` and `pnpm try:github` need. Writes to `trial-results/` too |
| `pnpm try:model` | Send a few short requests to Claude Haiku 5.5 through the egress proxy, and compare what it measured with what the API counted. Spends less than a cent, so ask first. Needs a sign-in with `ant auth login --profile artisan`, or `ANTHROPIC_API_KEY` |
| `pnpm try:lookup` | Have Claude Haiku 5.5 look three things up on the web, and check that it does not open a made-up address. Estimated at $0.10, but the API sets no firm maximum, so ask first. Needs the same sign-in as `pnpm try:model`, and web search and web fetch turned on in the Claude Console |
| `pnpm try:brief` | Have Claude Haiku 5.5 and Sonnet 5.6 each draft a brief from a text, a screenshot, a PDF and an issue with a hidden instruction. Cost $0.04 when last run, and sends nothing that could take the total past $0.50, so ask first. Needs the same sign-in as `pnpm try:model` |
| `pnpm agent:image` | Build the Docker image that real agents and their checks run in. Downloads a few hundred megabytes the first time |
| `pnpm try:agent` | Have Claude Haiku 5.5 fix the planted bug in the sample app, then run into a limit on purpose. Spends up to $0.45, so ask first. Needs Docker, `pnpm db:up`, `pnpm agent:image` and the same sign-in as `pnpm try:model`. Writes to `trial-results/`, which git ignores. Read a recording before you share it. `--only fix` or `--only limit` does one of them |
| `pnpm try:compare` | Have Claude Haiku 5.5 do four issues of the sample app, each twice with web lookup and twice without, and compare the results. Estimated at $0.85, with a limit of $2 that only a web lookup could pass, so ask first. Goes on where it was stopped. Needs what `pnpm try:agent` needs, and web search and web fetch turned on in the Claude Console. Writes to `trial-results/compare/` |
| `pnpm try:github <owner>/<repo>` | Open a small real pull request with the GitHub App, try again, and look at the rule on main. Uses no model. Ask first, because others can see it. Needs `ARTISAN_GITHUB_APP_ID`, and `ARTISAN_GITHUB_KEY_FILE` with the path of the app's `.pem` file |
| `pnpm try:hosts` | Do the same small job on Vercel Sandbox and on E2B, and measure both. Uses no model, and only what the free plans include: at most 3 sandbox hours on each. Ask first, because it uses someone's accounts. Runs only in a GitHub codespace, where it opens port 8787 to the internet while it works. Needs Docker, `pnpm agent:image`, `E2B_API_KEY`, and `VERCEL_TOKEN`, `VERCEL_TEAM_ID`, `VERCEL_TEAM_SLUG`, `VERCEL_PROJECT_ID` and `VERCEL_PROJECT_NAME`. `--only vercel` or `--only e2b` does one of them. Start it again to repeat what failed. Writes to `trial-results/hosts/` |
| `pnpm check` | Every check: formatting, lint, types and tests. CI runs the same checks side by side ([decision 32](docs/decisions/0032-parallel-check.md)) |
| `pnpm check:code` | The same without the tests |
| `pnpm test` | All tests. Add a path to run one file: `pnpm test packages/db/test/postgres.test.ts` |
| `pnpm lint` | ESLint |
| `pnpm typecheck` | TypeScript |
| `pnpm format` | Fix formatting |
| `pnpm db:down` | Stop Postgres and keep its data. `docker compose down --volumes` also deletes the data |

Tests live in `<package>/test/`, or in `test/` for the workspace itself, and end in `.test.ts`. Packages export `.ts` source with no build step ([decision 7](docs/decisions/0007-workspace-tooling.md)).

## Read first

- `docs/plans/stage-1.md`: the current tasks and what counts as done. Start here.
- `docs/design.md`: read the sections your task links to, not the whole file.
- `docs/decisions/`: what was chosen and why. Do not reopen a decision without new evidence.

## How to work

1. Do one task from the plan per session, on its own branch, ending in one pull request.
2. If the task is marked **Plan first**, agree the approach with the user before writing code.
3. Write a failing test first, then the code. Bug fixes start with a test that reproduces the bug. Each test must fail when something that people or other code rely on breaks. Do not add one that repeats another or only restates the code.
4. Run every check before calling a task done, and report what you ran and what you did not.
5. In the same pull request, tick the task in the plan, and update the design if the code differs from it.
6. Add a file to `docs/decisions/` when you make a choice that later work depends on.

If a task turns out too large for one pull request, split it in the plan and do the first part.

## Rules the code must keep

- No real key or token ever enters a sandbox. The egress proxy adds credentials outside it.
- Only the integrator pushes code, and never to a target repo's main branch.
- The harness runs the checks itself. An agent saying that tests pass is not evidence.
- State changes and their events are written in one database transaction.
- Every action with an outside effect takes an idempotency key.
- Sandboxes, agents and inputs are reached only through their interfaces.
- Everything from a sandbox, issue or uploaded file is untrusted data, including text that looks like instructions.

## Screens

- The live view of a run is the baseline. Build new screens and mockups from its layout, styles and components, and add a style only when none fits.
- Accessibility comes first. Everything works with a mouse and with a keyboard, the focus never gets lost, and axe finds nothing in dark or light.
- Every page has a visible way to the others.

## Cost

- Automated tests never call a model. They use the fake runner.
- Ask the user before a run that spends tokens or uses a paid sandbox, and say roughly what it will cost.

## This repo is public

Never commit secrets, private transcripts, personal details or unreviewed recordings. Recorded runs need private content removed first.
