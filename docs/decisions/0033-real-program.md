# 33. Start everything real with one command, and search each agent's sandbox from outside

**Choice:**
- `pnpm dev:real` starts the control plane and its API with Claude, Docker and the GitHub App, for the web app to use. It is the first program that makes a `GitHubIssues`, a `GitHubIntegrator` and a `ClaudeBriefWriter` together. It is built from `realParts`, which `pnpm try:agent` uses too.
- It has a database of its own, `artisan_real`. The first start adds the sample app and sets a monthly limit of $2. What a person changes later stays.
- Agents use Claude Sonnet 5.6, or what `--model` names. Briefs are drafted with Claude Haiku 5.5.
- Checks may reach the npm registry, because they install what the repo depends on. The program sets this, not a repo's settings.
- While an agent is at work, and once Claude has answered it, the program searches its sandbox for every key that the harness holds. Those are the key or token for Claude, GitHub's tokens, and the GitHub App's private key line by line, each also in base64 and the other forms that `holdSecrets` knows. It looks in the processes' variables and commands, in all files with those of the image, and in what Docker knows.
- The content of the sandbox comes out to the harness and is searched there. A key never goes in, not even to look for it. Each search also has to find a random mark that it left itself, and says that it is not complete if it does not.
- The sandbox of an agent ends only after it has been searched, or after three tries. In the first real runs, both agents were done in about a minute, and their sandboxes ended when 2.3 GB of them had been searched. Pausing or stopping a run waits for this too. Before the search, the sandbox is cut off from the egress proxy for good, because an agent that did not stop when it was told to could go on spending until its sandbox is gone. Cutting it off and not ending its processes keeps them there to be searched.
- Each run that ends or pauses gets its result and a recording in `trial-results/`, next to what the search found. The files say what was saved, so a restart neither loses nor repeats anything, and a save that failed is tried again. The recording of an agent is saved as soon as it has finished, also if its run goes on. A file that cannot be read as a recording is moved aside, not replaced. A key that was found once stays in the file. Git ignores that folder, and a person reads a recording before it is shared.
- Only one of these programs can run on a database, which a lock in Postgres makes sure of. If the program loses it, for example because Postgres restarts, it takes it again, or stops if another program was faster. A second one would repeat what the first does in the same runs.

**Why:** Stage 1 is done when no real key is found in the sandbox. The tests show that with a made-up key, but only a real run has the real ones. The sandbox of a working agent is the one that matters, because that agent is using the key.

**Limits:**
- The search reads about 2.5 GB, which took 12 to 43 seconds, depending on how many keys are held and how busy the sandbox is. It ends after three minutes for each place, or 20 GB, and is tried three times at most. An agent whose sandbox was not searched to the end is reported as such. If the search starts only after the agent is done, its processes are gone by then.
- It does not read the memory of processes, or look inside compressed files.
- An agent that is at work during a restart is missing from the recording. Unless its sandbox was searched before, it is also reported as not searched to the end, because the program does not know the tokens that it used before the restart.
- Checks for repos that need other hosts to install their dependencies cannot run yet.

**Rejected:**
- Searching with `grep` inside the sandbox: faster, and the tests of the egress proxy do it with a made-up key, but it would bring the real key in.
- Putting this in `apps/control-plane/src`: the program is for one person on one machine, and its settings are for the sample app.

**Revisit when:** Artisan is hosted, or a repo's check needs another host.
