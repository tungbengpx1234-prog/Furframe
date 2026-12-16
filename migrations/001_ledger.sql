create table if not exists ledger (
  id text primary key,
  kind text not null,
  created_at text not null,
  ip_hash text not null,
  amount_cents integer,
  cadence text,
  rescue_id text,
  rescue_name text,
  pet_name text,
  display_name text,
  story text,
  flagged integer not null default 0,
  flag_reasons text,
  appeal double precision,
  p30 double precision,
  wait_band text,
  photo_jpeg text
);

create index if not exists ledger_flagged on ledger (flagged, kind);

create table if not exists rate_hits (
  ip_hash text not null,
  created_at bigint not null
);

create index if not exists rate_ip on rate_hits (ip_hash, created_at);

create table if not exists form_tokens (
  id text primary key,
  issued_at bigint not null,
  ip_hash text not null,
  used integer not null default 0
);
