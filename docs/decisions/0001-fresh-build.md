# 1. Build fresh in TypeScript on Postgres

**Choice:** A new codebase in TypeScript, with Next.js for the web app, a separate Node service for the control plane, and DBOS for durable workflows on the same Postgres. The Claude Agent SDK is the first agent.

**Why:** The orchestrator is the part this project exists to design. One language gives one set of event types from sandbox to screen. DBOS resumes work after a crash without a separate workflow server.

**Rejected:**
- Forking Open-Inspect: quicker to start, but its orchestration is already decided. We borrow ideas instead.
- Temporal: proven, but another server to run. It is the fallback if DBOS falls short.
- Writing our own agent loop first: it delays a full working run. It can be added behind the runner interface later.

**Revisit when:** DBOS cannot reattach to a run after a restart, or cannot share a transaction with our tables.
