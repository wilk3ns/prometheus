-- migrate:up
-- T7 M-R2 R4 (ADR-S-T7-23b): the CONTRACT step. 0032 added commerce.order.campaign_id + campaign_pct next to the old flag and held the two equal with a bridge CHECK; the web clients and the core now read the campaign only,
-- so the old representation goes: the bridge, idx_order_beta_active and the column founding_beta_applied. The two CHECKs that read the flag are re-expressed on campaign_id (same rule: a campaign order carries no promo discount; a SWAP_DELTA
-- order carries no campaign and no promo code). The freeze trigger is re-created without the column. Nothing else on an order is touched: priced_sha256, quote_id, provider_payment_intent_id and the receipt keep their bytes.
SET LOCAL ROLE migrator;

DROP TRIGGER trg_order_campaign_freeze ON commerce."order";
CREATE OR REPLACE FUNCTION commerce.order_campaign_freeze() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF (NEW.campaign_id, NEW.campaign_pct) IS DISTINCT FROM (OLD.campaign_id, OLD.campaign_pct) THEN
    RAISE EXCEPTION 'ORDER_CAMPAIGN_FROZEN' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END $$;

ALTER TABLE commerce."order"
  DROP CONSTRAINT chk_order_campaign_bridge,
  DROP CONSTRAINT order_check1,
  DROP CONSTRAINT chk_order_swap_delta_shape;
DROP INDEX commerce.idx_order_beta_active;
ALTER TABLE commerce."order" DROP COLUMN founding_beta_applied;
ALTER TABLE commerce."order"
  ADD CONSTRAINT order_check1 CHECK (campaign_id IS NULL OR promo_discount_eur_cents = 0),
  ADD CONSTRAINT chk_order_swap_delta_shape CHECK (
    (order_kind = 'CART' AND swap_from_order_item_id IS NULL AND swap_target_application_id IS NULL)
    OR (order_kind = 'SWAP_DELTA' AND swap_from_order_item_id IS NOT NULL AND campaign_id IS NULL AND promo_code IS NULL)
  );
CREATE TRIGGER trg_order_campaign_freeze BEFORE UPDATE OF campaign_id, campaign_pct ON commerce."order" FOR EACH ROW EXECUTE FUNCTION commerce.order_campaign_freeze();

RESET ROLE;

-- migrate:down
SET LOCAL ROLE migrator;
-- the down restores the flag as "this order carries a campaign". It is refused while an order carries a campaign other than the founding-beta seed: the old shape cannot say which campaign, and the next up would label it a founding-beta order.
-- scripts/db-rollback-preflights.mjs refuses the same state first. The column returns at the END of the table (a column cannot be re-inserted in its old place); no statement names columns by position.
DO $guard$
BEGIN
  IF EXISTS (SELECT 1 FROM commerce."order" WHERE campaign_id IS NOT NULL AND campaign_id <> '5eed0000-0000-4000-8000-00000000be7a') THEN
    RAISE EXCEPTION '0033_DOWN_BLOCKED_CAMPAIGN_ORDERS: orders priced under another campaign exist' USING ERRCODE = '55000'; END IF;
END $guard$;
DROP TRIGGER trg_order_campaign_freeze ON commerce."order";
ALTER TABLE commerce."order" DROP CONSTRAINT order_check1, DROP CONSTRAINT chk_order_swap_delta_shape;
ALTER TABLE commerce."order" ADD COLUMN founding_beta_applied boolean NOT NULL DEFAULT false;
UPDATE commerce."order" SET founding_beta_applied = true WHERE campaign_id IS NOT NULL;
ALTER TABLE commerce."order"
  ADD CONSTRAINT chk_order_campaign_bridge CHECK (founding_beta_applied = (campaign_id IS NOT NULL)),
  ADD CONSTRAINT order_check1 CHECK ((NOT founding_beta_applied) OR (promo_discount_eur_cents = 0)),
  ADD CONSTRAINT chk_order_swap_delta_shape CHECK (
    (order_kind = 'CART' AND swap_from_order_item_id IS NULL AND swap_target_application_id IS NULL)
    OR (order_kind = 'SWAP_DELTA' AND swap_from_order_item_id IS NOT NULL AND NOT founding_beta_applied AND promo_code IS NULL)
  );
CREATE INDEX idx_order_beta_active ON commerce."order" (status) WHERE founding_beta_applied = true;
CREATE OR REPLACE FUNCTION commerce.order_campaign_freeze() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF (NEW.campaign_id, NEW.campaign_pct, NEW.founding_beta_applied) IS DISTINCT FROM (OLD.campaign_id, OLD.campaign_pct, OLD.founding_beta_applied) THEN
    RAISE EXCEPTION 'ORDER_CAMPAIGN_FROZEN' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_order_campaign_freeze BEFORE UPDATE OF campaign_id, campaign_pct, founding_beta_applied ON commerce."order" FOR EACH ROW EXECUTE FUNCTION commerce.order_campaign_freeze();
RESET ROLE;
