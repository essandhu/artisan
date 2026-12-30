# 5. Measure the harness from real use

**Choice:** Three layers: free replays with a fake agent on every code change, records from every real run, and a set of saved failure cases that starts empty and grows.

**Why:** Users care about the quality of the output, which a project's own tests and reviews cover. Real failures are the most useful cases, and they cost little to collect.

**Rejected:**
- A 108-run comparison of splitting against one agent: costly, and little use to the people using the harness.
- A small fixed set of test briefs: it would not scale to complex projects.

**Revisit when:** We want to claim publicly that splitting beats one agent. That needs a controlled comparison.
