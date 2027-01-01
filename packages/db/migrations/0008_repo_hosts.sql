-- The documentation and package sites that an agent at work on this repo may reach, such as
-- `registry.npmjs.org`. The egress proxy passes connections on to these and to nothing else.
alter table repo add allowed_hosts text[] not null default '{}';
