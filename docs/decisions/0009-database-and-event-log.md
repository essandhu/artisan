# 9. Write state and events with one function, in plain SQL

**Choice:**
- `recordRunEvent` in `packages/db` is the only way to change a run. In the caller's transaction it locks the run, applies the event with `applyRunEvent`, updates the tables and adds the event to the log.
- If it refuses an event, it undoes its own writes, so a caller that catches the error cannot save half of one.
- Writes go through a `Transaction` that belongs to one transaction and not to its connection. Its calls take turns, and it refuses new ones once it starts to end. Code in a DBOS transaction gets one from `joinTransaction`.
- `seq` comes from a counter on the run's row, so a rolled-back write leaves no gap.
- Workflows write events through DBOS's `node-pg` data source, which commits our rows and its own checkpoint together. They never write events in an ordinary DBOS step.
- The write function checks that an approval or edit names the latest brief version, because that is only certain while the run is locked.
- An attempt's cost can only go up, and may still be reported after the attempt ends. A run's spend is the sum of its attempts and is not stored twice.
- Queries are plain SQL through `pg`. Migrations are numbered `.sql` files, applied by a small script. A merged migration is never edited.
- Each test file that needs tables creates its own database and drops it afterwards.

**Why:** Tests kill a process after its write and restart it. Through the data source, each event is recorded once. In an earlier trial, a write in an ordinary DBOS step was recorded twice. There are few queries, and most depend on exact locking, which is clearest in SQL.

**Rejected:**
- A Postgres sequence for `seq`: it leaves gaps when a write is rolled back.
- Drizzle: typed queries and generated migrations, but two more packages, and the append-only rule still needs hand-written SQL.
- Kysely: its DBOS data source installs an older version than the current release.

**Revisit when:** Queries become numerous enough that hand-written row types cause mistakes, or writers to one run wait on each other noticeably.
