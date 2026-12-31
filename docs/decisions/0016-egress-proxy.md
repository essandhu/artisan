# 16. Run the egress proxy in the harness, and pass connections to it out of a sandbox without a network

**Choice:**
- A sandbox still has no network. If its spec lists hosts or credentials, a small program in it listens on the sandbox's own `127.0.0.1:3128`. It passes each connection to the harness through `docker exec`, as streams of HTTP/2 over one pipe.
- `EgressProxy` in `packages/sandbox` runs in the harness and decides what gets out. Keys are only in the harness's memory. Docker never has them.
- Listed hosts are reached as through any HTTPS proxy, by exact name and on port 443. The proxy looks the name up itself, and refuses one that leads to this machine or a private network.
- A request that needs a key goes to `http://127.0.0.1:3128/<credential>/…`. The proxy removes every key and cookie the sandbox sent, adds the real key, and sends the request to that credential's one host. Only the requests that the credential names are allowed. For the model these are sending a message and counting tokens.
- The host of a credential cannot be listed too. Inside an encrypted connection the proxy could not see what is sent, or with whose key. This holds for every credential the proxy has, also in a sandbox that does not get it.
- Commands get `HTTPS_PROXY`, `ANTHROPIC_BASE_URL` and a placeholder for the key, so ordinary tools and the Claude Agent SDK need no setup. A command's own variables come first.
- The control plane has one network setting for agents and another for checks. The one for checks has no place for credentials.
- What a sandbox may reach is kept in a label on its container, by name only. After a restart, the harness serves the sandbox again at the first call that starts or follows a command in it.
- Whoever holds a key for the harness gives it to `holdSecrets` in `packages/core`, which the proxy does when it is made. `removeSecrets` then also removes that exact text, and how it looks in a URL, in JSON and in base64. Everything that already calls it is covered.

**Why:** Without a network there is no route to an address, a name server or this machine, so nothing has to be locked down. It also works the same on Linux and in Docker's desktop app. If the harness stops, so does all spending.

**Limits:**
- While the harness is down, sandboxes reach nothing. An agent has to try again until it returns.
- Any program in an agent's sandbox can use the model through the proxy, not only the agent.
- A listed host can receive data from the sandbox.
- The proxy connects directly. It does not use a proxy that the harness's own machine may need.
- Some programs ignore `HTTPS_PROXY`, such as Node's own `fetch`, and so reach nothing. Setting `NODE_USE_ENV_PROXY=1` helps with newer versions of Node, but prints a warning, so it is left to the repo.
- A sandbox can have 256 connections open at once. More have to wait.
- A held key must be 16 to 1,000 ASCII characters without spaces. One that an agent splits or encodes in another way is not recognised.

**Rejected:**
- A proxy in a container of its own, on a Docker network without a way out: it would hold the key, need an image and a place to save what it measures, and the sandbox could reach whatever else listens on that network.
- Opening encrypted connections with a certificate of our own: every tool in every image would have to trust it, and only the model needs a key.
- HTTP/2 directly on the pipe in the harness: when the pipe broke, Node ended the whole process with an internal error. It gets a local socket in between. Nor does an HTTP/2 server listen there, because newer versions of Node end its connections when it stops listening.

**Revisit when:** A hosted provider brings its own egress control, or a sandbox needs something other than HTTPS.
