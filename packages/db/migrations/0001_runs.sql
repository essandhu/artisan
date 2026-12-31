-- The current state of every run, and the log of events that led to it.
-- Only `recordRunEvent` in src/run-log.ts writes to run, task, attempt, check_result and event.

create table repo (
  id text primary key,
  owner text not null,
  name text not null,
  default_branch text not null,
  check_command text not null,
  unique (owner, name)
);

create table run (
  id text primary key,
  repo_id text not null references repo,
  status text not null check (status in (
    'drafting', 'awaiting_approval', 'running', 'checking', 'paused', 'stopped', 'pull_request_open'
  )),
  requested text check (requested in ('pause', 'stop')),
  resume_to text check (resume_to in ('drafting', 'running', 'checking')),
  latest_brief_version integer,
  approved_brief_version integer,
  limit_micro_usd bigint not null check (limit_micro_usd > 0),
  limit_minutes bigint not null check (limit_minutes > 0),
  limit_sandboxes bigint not null check (limit_sandboxes > 0),
  -- The `seq` of the run's newest event. A sequence would leave gaps when a write is rolled back.
  last_seq integer not null check (last_seq > 0),
  created_at timestamptz not null,
  updated_at timestamptz not null,
  check (requested is null or status in ('drafting', 'running', 'checking')),
  check ((status = 'paused') = (resume_to is not null))
);

create table brief (
  run_id text not null references run,
  version integer not null check (version > 0),
  content jsonb not null check (jsonb_typeof(content) = 'object'),
  created_at timestamptz not null default clock_timestamp(),
  primary key (run_id, version)
);

-- A run can only name a brief whose content is saved.
alter table run
  add foreign key (id, latest_brief_version) references brief (run_id, version),
  add foreign key (id, approved_brief_version) references brief (run_id, version);

-- Keys that include the run stop an event from pointing at another run's task or attempt.
create table task (
  run_id text not null references run,
  id text not null,
  title text not null,
  branch text not null,
  created_at timestamptz not null,
  primary key (run_id, id)
);

create table attempt (
  run_id text not null references run,
  id text not null,
  -- Null while drafting the brief, because the task does not exist yet.
  task_id text,
  role text not null,
  model text not null,
  reserved_micro_usd bigint not null check (reserved_micro_usd >= 0),
  spent_micro_usd bigint not null default 0 check (spent_micro_usd >= 0),
  tokens jsonb,
  limit_minutes bigint not null check (limit_minutes > 0),
  started_at timestamptz not null,
  finished_at timestamptz,
  outcome text,
  commit text,
  transcript jsonb,
  question text,
  primary key (run_id, id),
  foreign key (run_id, task_id) references task,
  check ((finished_at is null) = (outcome is null))
);

create table check_result (
  run_id text not null references run,
  id text not null,
  command text not null,
  commit text not null,
  started_at timestamptz not null,
  finished_at timestamptz,
  result text check (result in ('passed', 'failed', 'could_not_run')),
  exit_code bigint,
  duration_ms bigint,
  log jsonb,
  primary key (run_id, id),
  check ((finished_at is null) = (result is null)),
  check ((result = 'passed') = (exit_code is not distinct from 0))
);

create table event (
  run_id text not null references run,
  seq integer not null check (seq > 0),
  at timestamptz not null,
  actor_kind text not null check (actor_kind in ('user', 'agent', 'system')),
  actor_id text not null,
  task_id text,
  attempt_id text,
  type text not null,
  version integer not null,
  payload jsonb not null,
  primary key (run_id, seq),
  foreign key (run_id, task_id) references task,
  foreign key (run_id, attempt_id) references attempt
);

create function refuse_change() returns trigger language plpgsql as $$
begin
  raise exception 'table % is append-only', tg_table_name;
end
$$;

create trigger append_only before update or delete or truncate on event
  for each statement execute function refuse_change();
create trigger append_only before update or delete or truncate on brief
  for each statement execute function refuse_change();
