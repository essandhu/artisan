# 12. Serve commands and events over plain HTTP, and remove secrets where text is stored

**Choice:**
- `startApi` in `apps/control-plane` uses Node's own HTTP server. Commands are POST requests, and each run has one stream of server-sent events. The command bodies have schemas in `packages/core`, so that the web app can share them.
- Every command needs an `Idempotency-Key` header with a UUID. It becomes the id of a new run or a message. For the other commands it counts only for that command on that run, so a reused key cannot swallow a stop.
- A stream sends each event with its `seq` as the id. It continues after the `Last-Event-ID` header, or after `?after=` on a first connection. This is exact because writers to a run take turns: once an event is visible, none with a lower `seq` can still appear.
- An open stream asks Postgres for new events every quarter of a second. It stays open after a run ends, because costs and cleanup can still be recorded, and while the database cannot be read, because a browser gives up for good on an error.
- The server listens only on this machine, and records everything as one person, whom its own settings name. It refuses other websites by their `Origin`, and refuses a `Host` other than localhost. The web app's origin must be listed.
- `removeSecrets` in `packages/core` replaces known kinds of secret with `[removed]`. `recordRunEvent`, `saveBrief` and `saveArtifact` call it, so no caller can skip it.
- DBOS keeps what steps return, so text from an agent is cleaned as it is read, and error messages as they are caught. Commands that go through DBOS take no free text.
- An id that looks like a secret is refused and not changed, because something else may refer to it.
- Text is cleaned before it is cut short. A check's output is kept with some room to spare until then, because half of a secret cannot be recognised.
- A check command that holds a secret is not run, because no real key may enter a sandbox. The run pauses before it pays for an agent. Running a cleaned command would fail for a reason that no agent can fix.

**Why:** A handful of addresses does not need a framework. Any page open in a browser can send requests to localhost, and these commands spend money. Events, briefs and DBOS's steps are kept for good, so a secret has to be gone before the first write.

**Limits:** Only secrets with a known shape are found: common key formats, private keys, passwords in a URL, and values that contain a digit and have a name such as `API_TOKEN` or `password`, also as a JSON field. A password in an ordinary sentence is not. Nothing writes the `repo` table yet. Whatever does must refuse a secret in a repo's settings.

**Rejected:**
- Express, Fastify or Hono: another dependency, mostly for routing nine addresses.
- WebSockets: commands already have ordinary requests, and browsers reconnect a stream of server-sent events by themselves.
- Postgres `LISTEN` and `NOTIFY`: it needs a connection of its own and a fallback for when that drops, to save a small query for each open page.
- Refusing any text that contains a secret: an agent that printed one would stop its run.

**Revisit when:** The control plane is hosted, which needs sign-in, or many people watch at once.
