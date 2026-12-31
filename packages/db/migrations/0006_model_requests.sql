-- What each request to a model cost, as the egress proxy measured it. Agents cannot write here, and
-- what they report about their own spending is kept apart, in `attempt`.
create table model_request (
  id text primary key,
  run_id text not null references run,
  attempt_id text not null,
  model text not null,
  -- The most it could cost. This counts until the request has ended, so also if the harness was
  -- killed in the middle of it.
  max_micro_usd bigint not null check (max_micro_usd >= 0),
  micro_usd bigint check (micro_usd >= 0),
  -- Null if the answer was cut off, because then nobody knows.
  tokens jsonb,
  started_at timestamptz not null default clock_timestamp(),
  ended_at timestamptz,
  foreign key (run_id, attempt_id) references attempt,
  check ((ended_at is null) = (micro_usd is null)),
  check (tokens is null or ended_at is not null)
);
create index model_request_attempt on model_request (run_id, attempt_id);
