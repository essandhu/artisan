-- Counts the changes to a repo's settings, so that two people cannot undo each other's.
alter table repo add version integer not null default 1 check (version > 0);
-- GitHub does not tell capital letters from small ones in names.
create unique index repo_on_github on repo (lower(owner), lower(name));
-- For the list of runs, the newest first.
create index run_created_at on run (created_at, id);
