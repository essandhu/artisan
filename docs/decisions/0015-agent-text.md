# 15. Store what agents write line by line, with a place among the events

**Choice:**
- What an agent writes goes into its own table, `agent_text`, in chunks of up to 2,000 characters. It is not in the event log, because nothing about a run's state follows from it.
- Each chunk has a place: the `seq` of the event it follows, and a `part` that counts the chunks after that event. `recordAgentText` takes the same lock as `recordRunEvent`, so nothing can turn up before something that was already read.
- The event stream sends both, read with one query. A chunk has the event name `text` and an id such as `12-3`, which a browser sends back when it reconnects. An event's id is still its `seq`.
- An agent reports text in pieces that may end anywhere, even within a word. Pieces are read as one text until an action starts or the agent finishes. Its other reports, such as what it spent, do not end a text.
- `SecretStream` in `packages/core` removes secrets from that text. It passes on whole lines only, and holds a private key until its end. Cookies are the only other known kind of secret that goes on after the end of a line, and those on the next line are recognised by what came before. `recordAgentText` removes secrets again, so no caller can skip it.
- A line or key that has grown past 32,000 characters is passed on, but never its newest 16,000.
- When an agent is stopped, fails or cannot be read to its end, the last word that was read is left out, because that could be half of a secret. So is a private key that has not ended. The rest of its last line is stored, even if its sandbox is lost.
- What waits for the end of its line is only in memory. After a restart or a lost connection, the agent's events are read again from the first one. The same events always give the same chunks with the same numbers, so none is lost or stored twice.
- When reading what an agent left fails, it is tried again, and only after the last try does the harness settle for the most that was read. This also counts what the agent spent.
- Chunks pass through DBOS with the events they came with, already cleaned, so both are written in one transaction.

**Why:** Once a chunk is stored and sent, it cannot be taken back, so a secret has to be whole before any of it is passed on. A line is the shortest piece for which that can be told, and people read text by the line anyway.

**Limits:**
- A line appears only once it is whole. A runner must end each message with a new line, or its last line waits for the next action.
- If the sandbox is lost while the server is down, what the agent wrote and was not stored yet is lost with it.
- A secret is not recognised if the agent starts an action in the middle of it, or splits it on purpose in some other way.
- The other limits of `removeSecrets` apply here too ([decision 12](0012-api-and-secret-removal.md)).
- After an update of the harness that changes how text is cut, a run that was under way can miss or repeat a few words.

**Rejected:**
- Text as run events: every word would be in the log that states are worked out from, and a replay would have to read all of it.
- A stream of its own for text: browsers allow few connections, and the order between two streams is not certain.
- Cleaning each piece as it arrives: half of a secret does not look like one.
- Passing text on after a pause in the writing, or at each space: a quoted password can have spaces, and a connection can stall within a key.
- Keeping unfinished lines in the database, to save reading an agent again: they can hold half of a secret.

**Revisit when:** Agents write so much that reading them again from the start is slow, or old text has to be deleted.
