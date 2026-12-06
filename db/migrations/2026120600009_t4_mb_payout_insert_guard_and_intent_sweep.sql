-- migrate:up
-- T4 M-B additive migration (0006-0008 stay byte-identical).

-- 1. CAC payouts are born PENDING_VEST. `PAID` has no writer in T4 (a payout run is T5/T6): a row INSERTed as PAID
--    (or APPROVED / CLAWED_BACK) would bypass the transition guard of 0008, which only fires on UPDATE. When a payout
--    writer ships, it needs its own ADR and relaxes this guard in its own migration.
CREATE FUNCTION commerce.cac_payout_guard_insert() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM 'PENDING_VEST' THEN
    RAISE EXCEPTION 'CAC_PAYOUT_INSERT_NOT_PENDING_VEST: %', NEW.status USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_cac_payout_guard_insert BEFORE INSERT ON commerce.cac_payout
  FOR EACH ROW EXECUTE FUNCTION commerce.cac_payout_guard_insert();

-- 2. Orphan-intent sweep marker (M-A acceptance: an intent minted for an order that could not attach it must never stay
--    payable). Two passes per order: `passes = 1` after the first examination (settle + 15 min), `passes = 2` after the
--    confirming one (settle + 24 h); only a row with `passes = 2` is final. Each pass is written AFTER it cancelled
--    every unattached intent Stripe returned. No foreign key and no PII: the marker outlives account deletion harmlessly.
CREATE TABLE commerce.intent_sweep (
  order_id uuid PRIMARY KEY,
  passes smallint NOT NULL DEFAULT 1 CHECK (passes IN (1, 2)),
  examined_at timestamptz NOT NULL DEFAULT now(),
  intents_found integer NOT NULL CHECK (intents_found >= 0),
  intents_cancelled integer NOT NULL CHECK (intents_cancelled >= 0)
);
GRANT SELECT, INSERT, UPDATE ON commerce.intent_sweep TO app_core;

-- migrate:down
DROP TABLE IF EXISTS commerce.intent_sweep;
DROP TRIGGER IF EXISTS trg_cac_payout_guard_insert ON commerce.cac_payout;
DROP FUNCTION IF EXISTS commerce.cac_payout_guard_insert();
