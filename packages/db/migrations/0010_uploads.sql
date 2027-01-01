-- Images and files that a person gave before there is a run. Creating a run copies those it names to
-- its artifacts, and the rest are deleted after a day.
create table upload (
  id text primary key,
  media_type text not null,
  -- What the person called the file.
  name text not null,
  content bytea not null,
  created_at timestamptz not null default clock_timestamp()
);
create index on upload (created_at);

-- Only for those that came from an upload.
alter table artifact add name text;
