-- The limit on all runs together in one calendar month (UTC). The newest row applies, so the table
-- also shows who changed it and when.
create table month_limit (
  id bigint generated always as identity primary key,
  micro_usd bigint not null check (micro_usd > 0),
  set_by text not null,
  at timestamptz not null default clock_timestamp()
);
insert into month_limit (micro_usd, set_by) values (20000000, 'default');

create trigger append_only before update or delete or truncate on month_limit
  for each statement execute function refuse_change();

-- Content that events point to, such as a check's output. Bytes, because output may not be text.
create table artifact (
  run_id text not null references run,
  id text not null,
  media_type text not null,
  content bytea not null,
  created_at timestamptz not null default clock_timestamp(),
  primary key (run_id, id)
);

-- How to reach an attempt's agent, so that recovery can end it and read what it spent.
create table attempt_agent (
  run_id text not null,
  attempt_id text not null,
  runner text not null,
  agent_id text not null,
  primary key (run_id, attempt_id),
  foreign key (run_id, attempt_id) references attempt
);

-- Commands from people that took effect. A command is noted here together with what it changed, so
-- sending it again with the same key is known to be a repeat.
create table applied_command (
  key text primary key,
  at timestamptz not null default clock_timestamp()
);

create index attempt_started_at on attempt (started_at);
create index event_budget_warned on event (at) where type = 'budget.warned';
