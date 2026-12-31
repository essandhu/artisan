-- What agents write, in short chunks. It is kept apart from the event log, because nothing about a
-- run's state follows from it. Only `recordAgentText` in src/run-log.ts writes here.
create table agent_text (
  run_id text not null references run,
  -- The event that it comes after, and its place among the chunks that come after the same one.
  after_seq integer not null,
  part integer not null check (part > 0),
  attempt_id text not null,
  -- Counts an attempt's chunks from 1, so that one sent again is known to be a repeat.
  number integer not null check (number > 0),
  at timestamptz not null,
  text text not null,
  primary key (run_id, after_seq, part),
  unique (run_id, attempt_id, number),
  foreign key (run_id, after_seq) references event (run_id, seq),
  foreign key (run_id, attempt_id) references attempt
);

create trigger append_only before update or delete or truncate on agent_text
  for each statement execute function refuse_change();
