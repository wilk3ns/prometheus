-- migrate:up
-- T7 M-Q (R4c H-1, M-21): no double purchase, and the failed-confirmation cap. 0001-0028 are FROZEN. Additive except where named.
--   1  commerce.order_hold: ONE row per (order, programme, season) an order keeps for its applicant while it is open (PENDING_PAYMENT / PENDING_PARENT) or paid (PAID / PARTIALLY_REFUNDED / DISPUTED) and the
--      programme is not refunded, swapped away or credited as ineligible. UNIQUE (applicant, programme, season): two orders of one applicant can never both hold the same programme, whatever the application
--      layer did (the layer checks first and answers 409 PROGRAM_ALREADY_PURCHASED / PROGRAM_IN_OPEN_ORDER; this index is what makes two concurrent writers safe). The holds are written by the order store with the order
--      and released by two triggers (the order leaves the held states; an item is swapped / refunded / credited), so a status change can never forget one.
--   2  commerce."order".close_reason admits ATTEMPTS_EXHAUSTED (the order closed because the vendor reported the capped number of failed confirmations: ADR-S-T7-21 per-order cap).
--   3  an index to count the vendor's `payment_intent.payment_failed` events of one PaymentIntent in a window (the cap and the applicant-level refusal read it).
SET LOCAL ROLE migrator;

-- 1. ------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE commerce.order_hold (
  order_id         uuid        NOT NULL REFERENCES commerce."order" (id) ON DELETE CASCADE,
  applicant_id     uuid        NOT NULL REFERENCES identity.applicant (id) ON DELETE CASCADE,
  program_id       text        NOT NULL,
  admission_season varchar(32) NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (order_id, program_id, admission_season)
);
CREATE UNIQUE INDEX uq_order_hold_applicant_program ON commerce.order_hold (applicant_id, program_id, admission_season);

-- the holds of what exists today: a paid programme first, then the newest open one; a duplicate that was already bought twice stays unguarded (history is not rewritten), the others are guarded from now on
INSERT INTO commerce.order_hold (order_id, applicant_id, program_id, admission_season)
SELECT DISTINCT ON (o.applicant_id, i.program_id, i.admission_season) o.id, o.applicant_id, i.program_id, i.admission_season
  FROM commerce.order_item i
  JOIN commerce."order" o ON o.id = i.order_id
 WHERE o.applicant_id IS NOT NULL
   AND o.status IN ('PENDING_PAYMENT', 'PENDING_PARENT', 'PAID', 'PARTIALLY_REFUNDED', 'DISPUTED')
   AND i.item_status IN ('ACTIVE', 'REFUND_PENDING')
 ORDER BY o.applicant_id, i.program_id, i.admission_season, (o.status IN ('PENDING_PAYMENT', 'PENDING_PARENT')), o.created_at DESC;
-- an open SWAP_DELTA order has no item yet: it holds the programme it upgrades to
INSERT INTO commerce.order_hold (order_id, applicant_id, program_id, admission_season)
SELECT o.id, o.applicant_id, o.priced_inputs_json -> 'items' -> 0 ->> 'program_id', o.priced_inputs_json -> 'items' -> 0 ->> 'admission_season'
  FROM commerce."order" o
 WHERE o.order_kind = 'SWAP_DELTA' AND o.applicant_id IS NOT NULL AND o.status IN ('PENDING_PAYMENT', 'PENDING_PARENT')
   AND o.priced_inputs_json -> 'items' -> 0 ->> 'program_id' IS NOT NULL
ON CONFLICT DO NOTHING;

CREATE FUNCTION commerce.order_hold_release_order() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  DELETE FROM commerce.order_hold WHERE order_id = NEW.id;
  RETURN NULL;
END $$;
CREATE TRIGGER trg_order_hold_release_order AFTER UPDATE OF status ON commerce."order"
  FOR EACH ROW WHEN (NEW.status IN ('FAILED', 'CANCELLED', 'REFUNDED') AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION commerce.order_hold_release_order();

CREATE FUNCTION commerce.order_hold_release_item() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  DELETE FROM commerce.order_hold
   WHERE order_id = NEW.order_id AND program_id = NEW.program_id AND admission_season = NEW.admission_season;
  RETURN NULL;
END $$;
CREATE TRIGGER trg_order_hold_release_item AFTER UPDATE OF item_status ON commerce.order_item
  FOR EACH ROW WHEN (NEW.item_status IN ('SWAPPED_PRE_PREFILL', 'CREDITED_INELIGIBLE', 'REFUNDED') AND OLD.item_status IS DISTINCT FROM NEW.item_status)
  EXECUTE FUNCTION commerce.order_hold_release_item();
REVOKE ALL ON FUNCTION commerce.order_hold_release_order(), commerce.order_hold_release_item() FROM PUBLIC;

GRANT SELECT, INSERT ON commerce.order_hold TO app_core;

-- 2. ------------------------------------------------------------------------------------------------------------------------------
ALTER TABLE commerce."order" DROP CONSTRAINT order_close_reason_check;
ALTER TABLE commerce."order" ADD CONSTRAINT order_close_reason_check
  CHECK (close_reason IN ('WINDOW_EXPIRED', 'LINK_EXPIRED', 'CART_EDIT', 'PI_CANCELED', 'OPS', 'ATTEMPTS_EXHAUSTED'));

-- 3. ------------------------------------------------------------------------------------------------------------------------------
CREATE INDEX idx_stripe_event_failed_by_intent ON commerce.stripe_event ((payload_allowlisted ->> 'payment_intent'), received_at)
  WHERE event_type = 'payment_intent.payment_failed';

RESET ROLE;

-- migrate:down
SET LOCAL ROLE migrator;
-- refused while an order was closed for exhausted attempts (its reason would have no home); scripts/db-rollback-preflights.mjs refuses the same state first. The holds are derived (rebuilt from the orders by the up), dropping them loses no history.
DO $guard$
BEGIN
  IF EXISTS (SELECT 1 FROM commerce."order" WHERE close_reason = 'ATTEMPTS_EXHAUSTED') THEN
    RAISE EXCEPTION '0029_DOWN_BLOCKED_ATTEMPTS_EXHAUSTED_ORDERS: orders were closed for exhausted payment attempts' USING ERRCODE = '55000'; END IF;
END $guard$;
DROP INDEX commerce.idx_stripe_event_failed_by_intent;
ALTER TABLE commerce."order" DROP CONSTRAINT order_close_reason_check;
ALTER TABLE commerce."order" ADD CONSTRAINT order_close_reason_check
  CHECK (close_reason IN ('WINDOW_EXPIRED', 'LINK_EXPIRED', 'CART_EDIT', 'PI_CANCELED', 'OPS'));
DROP TRIGGER trg_order_hold_release_item ON commerce.order_item;
DROP TRIGGER trg_order_hold_release_order ON commerce."order";
DROP FUNCTION commerce.order_hold_release_item();
DROP FUNCTION commerce.order_hold_release_order();
DROP TABLE commerce.order_hold;
RESET ROLE;
