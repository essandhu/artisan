-- How to show the app while an agent works on it. A repo without this has no preview.
alter table repo
  -- Starts the app and keeps running, such as `pnpm dev`. It should show edits as they are made.
  add preview_command text,
  -- Where the app then listens, inside the sandbox.
  add preview_port integer check (preview_port between 1 and 65535),
  add check ((preview_command is null) = (preview_port is null));
