# 12. Serve commands and events over plain HTTP, and remove secrets where text is stored

**Choice:**
- `startApi` in `apps/control-plane` uses Node's own HTTP server. Commands are POST requests, and each run has one stream of server-sent events. The command bodies have schemas in `packages/core`, so that the web app can share them.
- Every command needs an `Idempotency-Key` header with a UUID. It becomes the id of a new run or a message. For the other commands it counts only for that command on that run, so a reused key cannot swallow a stop.
- A stream sends each event with its `seq` as the id. It continues after the `Last-Event-ID` header, or after `?after=` on a first connection. This is exact because writers to a run take turns: once an event is visible, none with a lower `seq` can still appear.
- An open stream asks Postgres for new events every quarter of a second. It stays open while the database cannot be read, because a browser gives up for good on an error. It ends once the run is over and its sandboxes are gone, and 204 then tells the browser not to connect again.
- Browsers open at most six connections to one address, across all tabs. The server answers to both `localhost` and `127.0.0.1`, which count as two. `startApi` returns one for commands and one for streams, so that open pages never hold up a stop. Tried in Chromium with eight streams open: a stop sent to the streams' address waited, and one sent to the other was answered.
- The server listens only on this machine, and records everything as one person, whom its own settings name. It refuses other websites by their `Origin`, and refuses a `Host` other than localhost. The web app's origin must be listed.
- `removeSecrets` in `packages/core` replaces known kinds of secret with `[removed]`. `recordRunEvent`, `saveBrief` and `saveArtifact` call it, so no caller can skip it.
- DBOS keeps what steps return, so text from an agent is cleaned as it is read, and error messages as they are caught. Commands that go through DBOS take no free text.
- An id that looks like a secret is refused and not changed, because something else may refer to it.
- Text is cleaned before it is cut short. A check's output is kept with some room to spare until then, because half of a secret cannot be recognised.
- A check command that holds a secret is not run, because no real key may enter a sandbox. The run pauses before it pays for an agent. Running a cleaned command would fail for a reason that no agent can fix.

**Why:** A handful of addresses does not need a framework. Any page open in a browser can send requests to localhost, and these commands spend money. Events, briefs and DBOS's steps are kept for good, so a secret has to be gone before the first write.

**Limits:** What has no known shape is not found, and some text is removed by mistake. `packages/core/test/secrets.test.ts` holds examples of all of these.

- Found: most key formats that the scanner [gitleaks](https://github.com/gitleaks/gitleaks) recognises by their start, and some more, private keys, signed tokens, passwords in a URL, cookies, authorization headers, and values with a name such as `API_TOKEN`, `password`, `STRIPE_KEY` or `client_secret`. A name also counts in JSON, XML, command options, `.netrc` and coloured output.
- After `curl -u` and in `.netrc` any password counts. Elsewhere, a named value is left alone when it has no digit, is shorter than eight characters, starts with `$`, `<` or `{{`, or reads as code outside quotes, such as `readToken(…)` or `process.env.TOKEN`. So `PASSWORD=onlyletters` and `password: Xk9(fT2pLq7m` are stored.
- Also stored: a password in a sentence, after `==` or `-p`, or after a quote inside its own quotes, a value whose name goes on in other ways, such as `passwordValue`, a lower-case name such as `stripe_key`, what follows a backslash, a cookie after one in quotes, a name and value on separate lines, and anything encoded, such as in base64.
- Removed by mistake: an ordinary word of eight or more characters with a digit right after such a name, such as `token: Token2Type`, a cookie that is only an example, and an example password in a URL. Losing a word costs less than keeping a secret for good.
- A repo's settings are not cleaned but refused if they seem to hold a secret, because a command without its key would fail later for no clear reason ([decision 31](0031-repo-settings.md)).
- The exact keys that the harness holds are removed by their value too ([decision 16](0016-egress-proxy.md)).

**Rejected:**
- Running gitleaks itself: it is a separate program to install and start for every text, and it has no rule for some keys that matter here, such as those of Docker Hub and Groq. Its rules are the list to compare with when a new service appears.
- Express, Fastify or Hono: another dependency, mostly for routing nine addresses.
- WebSockets: commands already have ordinary requests, and browsers reconnect a stream of server-sent events by themselves.
- Postgres `LISTEN` and `NOTIFY`: it needs a connection of its own and a fallback for when that drops, to save a small query for each open page.
- Refusing any text that contains a secret: an agent that printed one would stop its run.

**Revisit when:** The control plane is hosted, which needs sign-in, or many people watch at once.
