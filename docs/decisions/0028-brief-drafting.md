# 28. Draft a brief with one request that sees only its sources, and let the harness say where each item is from

**Choice:**
- A brief has one fixed shape, `briefSchema` in `packages/core`: a title, a goal, and lists of constraints, acceptance criteria, references and open questions, with the sources it was drafted from. Each item has an id that stays the same from one version to the next.
- `BriefWriter` in `packages/core` is the interface, and `ClaudeBriefWriter` in `packages/sandbox` the first writer. It sends one request to the Claude API, which answers in a fixed JSON shape. The request holds our rules and the sources. It has no tools, no sandbox, and nothing of the repo. The user chose this on January 1, 2027, over also sending the repo's README and list of files.
- The harness decides where each item is from, and neither a model nor the web app can set it. `quoted` means that the words the model quotes really stand in the source it names, apart from spaces and line breaks. They need at least 8 characters, or have to be the whole source. `edited` means that a person wrote or changed the item. `unchecked` means that the model names an image or a PDF, which the harness cannot read. Everything else is `suggested`.
- Drafting starts as soon as a run is created, in the run's first stretch of work. Its attempts are `draft-1` and so on, with the role `brief-writer`. They belong to no task, and agents still count from `attempt-1`.
- Claude Haiku 5.5 drafts unless another model is chosen. The API first counts the tokens of the request, which is free. More than 90,000 are refused, and the answer may have 8,000. So the most that one request can cost is known: about $0.02 on Haiku, and $0.35 on Claude Sonnet 5.6. A draft reserves that, or what is left of the run's or the month's limit if that is less. It is not sent if its own highest cost does not fit.
- A failure that cost nothing is tried again by itself, up to five times. Any other pauses the run, and a person who resumes it starts another draft. The same happens if the server stops while a request is under way: nothing is sent again by itself, and the highest cost of that request counts.
- A pause or a stop waits for a request that was already sent, which gets at most three minutes to answer once it is sent, and nothing more is sent after it. If a brief comes of it, a run that was to be paused waits for approval, and one that was to be stopped stops.
- `GET /runs/{id}/brief` gives the newest version. `POST` to the same address saves the next one, and names the version it replaces.
- The approved brief is the agent's task. Its criteria go through `acceptanceCriteria`, and its title names the task and the pull request. The agent also gets up to 40,000 characters of the sources, as quoted data, and is told to go by the brief where they differ.
- How images, files and GitHub issues become sources is in [decision 29](0029-images-files-and-issues.md). A brief from before this has no fixed shape, so its run has to be started again.

**Why:** A model that reads an issue can be taken over by it. With no tools, no secrets and no repo, the worst that it can do is write a bad brief, and a person reads that before any code is written. One request with a known highest cost also never passes a limit, unlike a lookup.

**Limits:**
- `quoted` says that the words are there, and not that the item follows from them. An instruction hidden in a source, if the model obeys it, is marked as quoted from that source.
- The brief cannot name the repo's files or how it does things, because its writer has not seen them. The agent finds those out.
- Without streaming, an answer that is cut off brings nothing, and its highest cost counts.
- Outside the tests, only `pnpm try:brief` makes a `ClaudeBriefWriter`. The program that task 15 uses will too. No real model has drafted a brief with it yet.
- The time that a draft takes does not count towards the run's minutes. Otherwise a run of one minute could never start an agent. Five tries can take longer than a minute, but each has a time limit of its own.

**Rejected:**
- Sending the README and the list of files too: briefs might fit the repo better, but the user does not want it for now.
- An agent in a sandbox that reads the repo first: better questions, but it costs as much as a small task, for every run.
- Letting the model say which items are quoted: a hidden instruction could then pass for the person's own words.
- Breaking off the request when a person asks for a stop: the API may charge the same for it, and the cost would not be known.
- Sending the request again after a restart: the API does not know a repeat, so it could be paid for twice without anyone asking.

**Revisit when:** the trial after task 12b shows how good the drafts are and what they cost, or agents often go wrong because a brief did not know the repo.
