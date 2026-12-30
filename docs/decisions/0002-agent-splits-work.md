# 2. An agent divides the work, and code enforces the limits

**Choice:** A planning agent decides how to split a run into tasks, and can re-plan as tasks finish. Ordinary code flags overlapping files, enforces budgets and asks for approval. The agent that wrote the code resolves its merge conflicts. The integrator is code, not an agent.

**Why:** Cursor, Devin and Codex also leave the split to an agent. Cursor dropped a separate integrator role because it became a bottleneck. One agent stays the default, since parallel agents often do worse on shared code.

**Rejected:**
- Fixed rules that choose the split: they cannot judge what a change means.
- Letting parallel agents coordinate among themselves: Cursor reports that this failed.

**Revisit when:** Run records show that splits rarely pay off, or that people often override them.
