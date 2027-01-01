-- Where a separate reader may look up what agents ask. These are apart from `allowed_hosts`, so that
-- the sandbox cannot send anything to a site that is only read. Each name includes the sites below
-- it. The API may not search more than 64 in one request.
alter table repo
  add lookup_sites text[] not null default '{}' check (cardinality(lookup_sites) <= 64),
  add lookup_whole_web boolean not null default false,
  -- How many questions each attempt may ask. None turns lookups off, whatever is listed.
  add lookups_per_attempt integer not null default 10 check (lookups_per_attempt between 0 and 100);
