-- Why an attempt failed, so that recovery can depend on the cause.
alter table attempt
  add column failure jsonb,
  add check ((outcome is not distinct from 'failed') = (failure is not null));
