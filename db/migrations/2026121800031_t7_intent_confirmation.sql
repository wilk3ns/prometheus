-- migrate:up
-- T7 M-R (founder directive 2026-12-17, Stripe idempotency point 4): an unknown outcome of a PaymentIntent create (timeout, 5xx, lost response) never closes the order.
--   The order stays open and is "being confirmed": one row here, retried under the SAME deterministic key with a backoff until the intent is adopted, the order leaves the open state, or the horizon passes.
--   No FK and no PII (same shape as intent_sweep_claim). 0001-0030 are FROZEN; this only adds.
SET LOCAL ROLE migrator;

CREATE TABLE commerce.intent_confirmation (
  order_id         uuid PRIMARY KEY,
  attempts         integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  first_unknown_at timestamptz NOT NULL,
  next_try_at      timestamptz NOT NULL
);
CREATE INDEX idx_intent_confirmation_due ON commerce.intent_confirmation (next_try_at);
GRANT SELECT, INSERT, UPDATE, DELETE ON commerce.intent_confirmation TO app_core;

RESET ROLE;

-- migrate:down
SET LOCAL ROLE migrator;
DROP TABLE commerce.intent_confirmation;
RESET ROLE;
