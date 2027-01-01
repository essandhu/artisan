# 25. Run the Claude agent as one command in its sandbox, and keep its transcript outside

**Choice:**
- `ClaudeAgentRunner` in `packages/runner` is the first real runner. Each agent is one command in its sandbox: a small program that the harness sends, which runs the Claude Agent SDK from the sandbox's image. `packages/runner/image` has the Dockerfile, with fixed versions, and `pnpm agent:image` builds it. The checks run in the same image.
- The program prints a line for each thing that happened, and the harness turns those lines into events. A reader always starts from the first line, so a restarted harness sees the same events again with the same numbers. Nothing about an agent is kept in the harness's memory.
- Messages to an agent, and the request to stop, are files that the harness writes and the program looks for. The name of a file comes from the message's id, so sending one twice changes nothing. A message that arrives while the agent writes its last answer gets a turn of its own, unless the agent is being stopped. Then it waits for the next agent.
- A person sees an agent's question once the agent has ended. So a message that arrives before that is not taken as the answer, and the attempt still ends as `needs_input`.
- A sandbox cannot be asked whether it has an agent. So `find` asks for a command that does nothing, with the agent's key. If there was an agent, the sandbox returns that one. If not, none can start with that key later.
- The agent has tools to read, search and edit files and to run commands, and one of our own to ask a person a question. Web search, web fetch, helper agents and background commands are off. The repo's own Claude settings are not loaded, because they could start programs or change the limits. The agent is told to read the repo's `CLAUDE.md` or `AGENTS.md` itself.
- Inside the sandbox nothing asks for permission. The sandbox and the egress proxy are what limit the agent.
- Every request names the attempt's model and asks for at most 16,000 tokens of output, so that it fits in what is left of a limit.
- When the egress proxy refuses a request for the limit, the attempt ends as `limit_reached`. The runner recognises the proxy's words, which are in one place in `packages/core`.
- When an agent has ended, the harness reads its transcript out of the sandbox and keeps it with the run, under an id of its own. A later agent can only go on from a transcript of its own run. Ids that a sandbox names are never used.
- A transcript that holds a known secret is not kept. Removing the secret would change the transcript, and the API may refuse one that was changed. The same goes for one with more than 10 MB of text, because looking through it for secrets takes several seconds. Images and PDFs that the agent opened are left out of that search, because their base64 often looks like a secret by chance. The harness's own keys are still looked for in them, also as base64. Other secrets in them are not found. The SDK keeps each of them twice, so a transcript may have 64 MB in all. The next agent then starts afresh, with the brief, the code and every message. It does not go on from an older transcript, which would know nothing of what the last agent changed or asked. Only an agent that left nothing at all is passed over.
- An agent whose transcript cannot be used fails as `resume_failed` before it costs anything, unless it is the API that refuses it.
- After an agent's work is saved, the harness compares the commit with what was loaded, and records a `file.changed` event for each file. It lists at most 1,000, and the commit holds them all.
- Each repo lists hosts that its agents may reach, in `repo.allowed_hosts`. Sandboxes for checks do not get them.
- `pnpm try:agent` does real runs on the sample app. They count towards a limit of $1 in all, in a database of their own. Deleting the local data with `docker compose down --volumes` also forgets what they have cost, so the Claude workspace needs a spending limit too. A run that was cut off is stopped the next time, and not continued. It opens no pull request, and writes the changes and a recording to a folder that git ignores. It looks for secrets, email addresses and the user's name in each recording, and a person reads it before it is shared.

**Why:** A command and its output are what every sandbox provider offers, and providers already let a restarted harness find a command and read it from the start. So a runner needs nothing new from them, and the agent's program needs no port and no connection to the harness.

**Limits:**
- An agent could change what the program prints, or end it. It can then lie about its own work, but the harness measures the cost, the changed files and the checks by itself.
- An agent that is stopped gets 8 seconds to end its turn, and then is cut off. Its transcript is still kept.
- To stop an agent, its program cancels the messages that still wait in the SDK. The SDK's types leave that option out, so a later version could drop it. A test with the real SDK would show that.
- A fresh agent is not told what the last one asked, only what people answered.
- The image takes up about 3.5 GB, mostly for the system and the SDK's program.
- Wrong guesses about what is a secret cost a run its transcript, but never its code.

**Rejected:**
- The SDK in the harness, with only its tools in the sandbox: each of its tools would have to be built again, and a bug in one could reach the harness's own machine.
- A server in the sandbox that the harness connects to: each provider offers ports in its own way, and it would have to find its place again after a lost connection.
- Installing the SDK when a sandbox starts: slower, and each sandbox would need to reach the package registry.
- Loading the repo's Claude settings: useful for some repos, but anyone who can change the repo could then change what the agent may do.

**Revisit when:** A second kind of agent is added, repos need images of their own, or the SDK can run without its own program.
