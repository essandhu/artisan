# 4. The harness runs every check

**Choice:** The harness runs checks itself, in a clean sandbox, from committed code. Each repo defines its quality steps in a workflow file read from its main branch. Test-driven development is a preset with locked tests.

**Why:** An agent's claim that tests pass is not evidence, and an agent could otherwise weaken its own checks.

**Rejected:** Asking the agent to follow a process in its prompt, with nothing to enforce it.

**Revisit when:** Clean check sandboxes make runs too slow or too costly to use.
