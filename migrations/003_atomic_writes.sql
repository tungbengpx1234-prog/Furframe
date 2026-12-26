alter table form_tokens add column if not exists claim_id text;
alter table rate_hits add column if not exists write_id text;

create table if not exists write_guard (
  k integer primary key,
  v integer not null check (v = 1)
);
