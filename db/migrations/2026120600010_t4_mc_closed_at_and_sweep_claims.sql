-- migrate:up
-- ENG-T4 M-C + M-B review follow-ups (migrations 0006-0009 are frozen; this one only adds).
--
-- 1. `commerce."order".closed_at`: when the order LEFT the open state (T-CLOSE, T-PAID, the FAIL path). Nullable: an
--    order that is still open, or one closed before this migration, falls back to paid_at / payment_window_expires_at
--    in the readers (coalesce(closed_at, paid_at, payment_window_expires_at)). CONSULT-6 Q4 measures the orphan-intent
--    grace from the moment the order stopped being open.
ALTER TABLE commerce."order" ADD COLUMN closed_at timestamptz;
UPDATE commerce."order"
   SET closed_at = coalesce(paid_at, payment_window_expires_at)
 WHERE status NOT IN ('PENDING_PAYMENT', 'PENDING_PARENT') AND closed_at IS NULL;

-- 2. Orphan-intent sweep: a per-order lease + backoff. A row is a CLAIM (next_try_at = lease end) while a sweeper works
--    on the order and a BACKOFF (attempts, next_try_at) after it failed or could not decide; it is deleted when the order
--    was examined. Two concurrent sweepers cannot both examine an order, and a stuck order leaves the head of the queue.
--    No FK, no PII (same as intent_sweep).
CREATE TABLE commerce.intent_sweep_claim (
  order_id    uuid PRIMARY KEY,
  attempts    integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_try_at timestamptz NOT NULL
);
GRANT SELECT, INSERT, UPDATE, DELETE ON commerce.intent_sweep_claim TO app_core;

-- 3. ORPHAN_INTENT_SUCCEEDED is paged once per (order, intent): the INSERT that wins is the one that pages.
CREATE TABLE commerce.orphan_intent_alert (
  order_id   uuid NOT NULL,
  intent_id  text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (order_id, intent_id)
);
GRANT SELECT, INSERT ON commerce.orphan_intent_alert TO app_core;

-- migrate:down
DROP TABLE IF EXISTS commerce.orphan_intent_alert;
DROP TABLE IF EXISTS commerce.intent_sweep_claim;
ALTER TABLE commerce."order" DROP COLUMN IF EXISTS closed_at;
