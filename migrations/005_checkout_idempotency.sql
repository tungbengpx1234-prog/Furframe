create table if not exists checkout_idempotency (
  idempotency_key text primary key,
  response_json text not null,
  created_at bigint not null
);
