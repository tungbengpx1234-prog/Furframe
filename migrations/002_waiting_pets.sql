-- Migration 002: waiting pets and ledger.waiting_pet_id
-- Compatible with Postgres/PGlite and SQLite/D1 (REAL, ADD COLUMN).

create table if not exists waiting_pets (
  id text primary key,
  name text not null,
  species integer not null,
  age_months integer not null,
  rescue_id text not null,
  rescue_name text not null,
  photo_url text not null,
  daily_cost_cents integer not null,
  goal_cents integer not null,
  p_wait_100 real not null default 0,
  is_demo integer not null default 1,
  created_at text not null
);

alter table ledger add column waiting_pet_id text;

create index if not exists ledger_waiting_pet on ledger (waiting_pet_id, flagged, kind);

-- Seed 8 demo listings. Funded progress starts at $0 (no ledger rows).
-- p_wait_100 is a placeholder; the app recomputes it with the shipped ONNX models.
insert into waiting_pets (id, name, species, age_months, rescue_id, rescue_name, photo_url, daily_cost_cents, goal_cents, p_wait_100, is_demo, created_at)
values ('wait-bruno', 'Bruno', 1, 42, 'raintree', 'Rain Tree Shelter (demo)', '/samples/labrador.jpg', 400, 12000, 0, 1, '2026-12-26T00:00:00.000Z');
insert into waiting_pets (id, name, species, age_months, rescue_id, rescue_name, photo_url, daily_cost_cents, goal_cents, p_wait_100, is_demo, created_at)
values ('wait-tessa', 'Tessa', 1, 36, 'raintree', 'Rain Tree Shelter (demo)', '/samples/spaniel.jpg', 300, 9000, 0, 1, '2026-12-26T00:00:00.000Z');
insert into waiting_pets (id, name, species, age_months, rescue_id, rescue_name, photo_url, daily_cost_cents, goal_cents, p_wait_100, is_demo, created_at)
values ('wait-bobby', 'Bobby', 1, 72, 'harbor', 'Harbor Lane Rescue (demo)', '/samples/mixed-dog.jpg', 300, 9000, 0, 1, '2026-12-26T00:00:00.000Z');
insert into waiting_pets (id, name, species, age_months, rescue_id, rescue_name, photo_url, daily_cost_cents, goal_cents, p_wait_100, is_demo, created_at)
values ('wait-nori', 'Nori', 2, 30, 'eastmarket', 'East Market Foster Network (demo)', '/samples/cat.jpg', 300, 9000, 0, 1, '2026-12-26T00:00:00.000Z');
insert into waiting_pets (id, name, species, age_months, rescue_id, rescue_name, photo_url, daily_cost_cents, goal_cents, p_wait_100, is_demo, created_at)
values ('wait-marigold', 'Marigold', 2, 84, 'eastmarket', 'East Market Foster Network (demo)', '/samples/calico.jpg', 300, 9000, 0, 1, '2026-12-26T00:00:00.000Z');
insert into waiting_pets (id, name, species, age_months, rescue_id, rescue_name, photo_url, daily_cost_cents, goal_cents, p_wait_100, is_demo, created_at)
values ('wait-iris', 'Iris', 2, 66, 'harbor', 'Harbor Lane Rescue (demo)', '/samples/tabby-blue.jpg', 300, 9000, 0, 1, '2026-12-26T00:00:00.000Z');
insert into waiting_pets (id, name, species, age_months, rescue_id, rescue_name, photo_url, daily_cost_cents, goal_cents, p_wait_100, is_demo, created_at)
values ('wait-pip', 'Pip', 1, 2, 'harbor', 'Harbor Lane Rescue (demo)', '/samples/puppy.jpg', 300, 9000, 0, 1, '2026-12-26T00:00:00.000Z');
insert into waiting_pets (id, name, species, age_months, rescue_id, rescue_name, photo_url, daily_cost_cents, goal_cents, p_wait_100, is_demo, created_at)
values ('wait-clove', 'Clove', 2, 2, 'eastmarket', 'East Market Foster Network (demo)', '/samples/kitten.jpg', 200, 6000, 0, 1, '2026-12-26T00:00:00.000Z');
