-- migrate:up
-- T8 P11 (ENG-T8 ADR-S-T8-11 items 4-7, A1 H-6). 0001-0037 are FROZEN; this only adds.
--   1  uq_order_open_cart: one open CART order per applicant (a SWAP_DELTA order stays outside it). Refused while duplicates exist, naming them.
--   2  commerce.campaign_hold_signal: which campaign-priced orders came from which client address, as a keyed reference (never the address). Transient: the settlement audit removes rows after 7 days.
SET LOCAL ROLE migrator;

-- 1. ------------------------------------------------------------------------------------------------------------------------------
DO $pre$
DECLARE
  v_dups text;
BEGIN
  SELECT pg_catalog.string_agg(d.orders, '; ') INTO v_dups
    FROM (SELECT pg_catalog.string_agg(o.id::text, ',' ORDER BY o.id) AS orders
            FROM commerce."order" o
           WHERE o.order_kind = 'CART' AND o.status IN ('PENDING_PAYMENT', 'PENDING_PARENT') AND o.applicant_id IS NOT NULL
           GROUP BY o.applicant_id
          HAVING count(*) > 1
           LIMIT 20) d;
  IF v_dups IS NOT NULL THEN
    RAISE EXCEPTION 'ORDER_DUPLICATE_OPEN_CART: close all but one open CART order per applicant first (order ids, one group per applicant): %', v_dups USING ERRCODE = '23505';
  END IF;
END $pre$;

CREATE UNIQUE INDEX uq_order_open_cart ON commerce."order" (applicant_id)
  WHERE order_kind = 'CART' AND status IN ('PENDING_PAYMENT', 'PENDING_PARENT');

-- 2. ------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE commerce.campaign_hold_signal (
  order_id    uuid PRIMARY KEY REFERENCES commerce."order" (id) ON DELETE CASCADE,
  campaign_id uuid NOT NULL,
  -- crypto.opaqueRef('campaign-hold-ip', ...): a keyed, domain-separated reference, 32 hex characters
  ip_hmac     character(32) NOT NULL CONSTRAINT chk_campaign_hold_signal_ip CHECK (ip_hmac ~ '^[0-9a-f]{32}$'),
  trusted_net boolean NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_campaign_hold_signal_ip ON commerce.campaign_hold_signal (campaign_id, ip_hmac);
CREATE INDEX ix_campaign_hold_signal_created ON commerce.campaign_hold_signal (created_at);
GRANT SELECT, INSERT, DELETE ON commerce.campaign_hold_signal TO app_core;

RESET ROLE;

-- migrate:down
SET LOCAL ROLE migrator;
DROP TABLE commerce.campaign_hold_signal;
DROP INDEX commerce.uq_order_open_cart;
RESET ROLE;
