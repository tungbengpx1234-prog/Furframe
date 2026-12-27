-- Worker checkout request identity: original normalized requested amount, separate from the recorded (goal-capped) amount.
-- Rows written before this migration keep NULL and are matched against the recorded amount as before.
alter table ledger add column if not exists requested_amount_cents integer;
