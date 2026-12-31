-- The first request of an attempt that did not fit in what was left of its limit, as the egress proxy
-- found out. The attempt is stopped then, although it has not spent everything.
create table model_refusal (
  run_id text not null references run,
  attempt_id text not null,
  -- The most that the request could have cost.
  max_micro_usd bigint not null check (max_micro_usd >= 0),
  at timestamptz not null default clock_timestamp(),
  primary key (run_id, attempt_id),
  foreign key (run_id, attempt_id) references attempt
);
