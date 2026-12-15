-- migrate:up
-- T7 M-R2 R2 (ADR-S-T7-23b: the Founding Beta becomes campaign #1). 0001-0031 are FROZEN. EXPAND step: this only adds; the old representation (order.founding_beta_applied, its CHECKs and its index) stays until the
-- contract migration (0033, after the web clients switch, R4). Two representations of ONE fact exist for the length of R2-R3 and a bridge CHECK holds them equal.
--   1  commerce.price_campaign: immutable rows but for the decision / end (one uniform whole percent off one catalogue's list, a window and/or a seat cap, at most one campaign in force at any instant), plus the seed row
--      of the Founding Beta under its fixed id. The definers that propose / decide / cancel / end campaigns are NOT here (R5, their own migration): until then a campaign is the seed only.
--   2  commerce."order".campaign_id + campaign_pct: the terms the order was priced under, frozen at create. Backfilled from founding_beta_applied (seed id, 30). The bridge CHECK keeps the old flag equal to "has a campaign".
--      priced_sha256, quote_id, provider_payment_intent_id and receipt_snapshot_json are NOT touched (an open order keeps its pi-create idempotency key).
--      A BEFORE UPDATE trigger refuses any later change of the three columns (0033 re-creates it without founding_beta_applied when it drops that column).
--   3  commerce.active_campaign() (the campaign in force now) and commerce.campaign_seats_taken(id) (seats = paid or open orders carrying it; refunded keeps its seat; derived, never decremented). The counter is READ by R3, not yet by the code.
SET LOCAL ROLE migrator;

-- 1. ------------------------------------------------------------------------------------------------------------------------------
-- the span a campaign is in force: from its start to the earlier of its planned end and its manual end; a campaign with neither runs open-ended
CREATE FUNCTION commerce.campaign_period(p_starts timestamptz, p_ends timestamptz, p_ended timestamptz) RETURNS tstzrange
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT pg_catalog.tstzrange(p_starts, COALESCE(LEAST(p_ends, p_ended), 'infinity'::timestamptz), '[)') $$;

CREATE TABLE commerce.price_campaign (
  id                        uuid        NOT NULL PRIMARY KEY,
  code                      text        NOT NULL UNIQUE CHECK (code ~ '^[A-Z][A-Z0-9_]{2,31}$'),
  label_key                 text        NOT NULL CHECK (label_key IN ('campaign.founding_beta', 'campaign.sale')),
  catalog                   text        NOT NULL CHECK (catalog IN ('BETA_PRE_VAT', 'OPTION_C_VAT_INCLUSIVE')),
  pct                       smallint    NOT NULL CHECK (pct BETWEEN 1 AND 90),
  starts_at                 timestamptz NOT NULL,
  ends_at                   timestamptz,
  seat_cap                  integer     CHECK (seat_cap BETWEEN 1 AND 100000),
  status                    text        NOT NULL CHECK (status IN ('PROPOSED', 'SCHEDULED', 'WITHDRAWN', 'REJECTED', 'CANCELLED', 'ENDED')),
  source                    text        NOT NULL CHECK (source IN ('SEED', 'BACKOFFICE')),
  reason_code               text        NOT NULL CHECK (reason_code ~ '^[A-Z][A-Z0-9_]{2,63}$'),
  proposed_by_admin_id      uuid        REFERENCES ops.admin_user (id),
  proposed_at               timestamptz NOT NULL DEFAULT now(),
  decided_by_admin_id       uuid        REFERENCES ops.admin_user (id),
  decided_at                timestamptz,
  decision_challenge_sha256 char(64),
  ended_at                  timestamptz,
  -- who closed a SCHEDULED campaign (cancelled before it starts, or ended while in force), and the step-up challenge they signed: their own columns, so the approver's are never overwritten
  closed_by_admin_id        uuid        REFERENCES ops.admin_user (id),
  closed_at                 timestamptz,
  close_challenge_sha256    char(64),
  payload_sha256            char(64)    NOT NULL,
  CONSTRAINT chk_pc_window  CHECK (ends_at IS NULL OR ends_at > starts_at),
  -- a campaign is bounded by a window, a seat cap or both: never open-ended in both
  CONSTRAINT chk_pc_bounded CHECK (ends_at IS NOT NULL OR seat_cap IS NOT NULL),
  CONSTRAINT chk_pc_source  CHECK ((source = 'SEED') = (proposed_by_admin_id IS NULL)),
  CONSTRAINT chk_pc_decision CHECK ((decided_by_admin_id IS NULL) = (decided_at IS NULL)),
  CONSTRAINT chk_pc_closed  CHECK ((closed_by_admin_id IS NULL) = (closed_at IS NULL)),
  CONSTRAINT chk_pc_ended   CHECK ((status = 'ENDED') = (ended_at IS NOT NULL) AND (ended_at IS NULL OR ended_at >= starts_at)),
  -- one campaign in force at any instant (the scheduled and the ended ones count; a proposal does not)
  CONSTRAINT ex_pc_one_at_a_time EXCLUDE USING gist (commerce.campaign_period(starts_at, ends_at, ended_at) WITH &&) WHERE (status IN ('SCHEDULED', 'ENDED'))
);

-- the Founding Beta (finance/02 section 3.2): 30 % off the pre-VAT list, strictly the first 50 students, open-ended in time (the cutover to Option C ends it)
INSERT INTO commerce.price_campaign (id, code, label_key, catalog, pct, starts_at, ends_at, seat_cap, status, source, reason_code, payload_sha256)
VALUES ('5eed0000-0000-4000-8000-00000000be7a', 'FOUNDING_BETA', 'campaign.founding_beta', 'BETA_PRE_VAT', 30, '2026-01-01T00:00:00Z', NULL, 50, 'SCHEDULED', 'SEED', 'LAUNCH', repeat('0', 64));

-- the table is immutable but for ONE decision and ONE close: the terms are fixed at insert; the decision columns are written once, by the transition out of PROPOSED; the close columns and the end instant are written
-- once, by the transition out of SCHEDULED; nothing is edited within a status (an ENDED campaign cannot be revived by a later `ended_at`); a row is never deleted
CREATE FUNCTION commerce.price_campaign_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'PRICE_CAMPAIGN_IMMUTABLE' USING ERRCODE = '23514'; END IF;
  IF (NEW.id, NEW.code, NEW.label_key, NEW.catalog, NEW.pct, NEW.starts_at, NEW.ends_at, NEW.seat_cap, NEW.source, NEW.reason_code, NEW.proposed_by_admin_id, NEW.proposed_at, NEW.payload_sha256)
     IS DISTINCT FROM
     (OLD.id, OLD.code, OLD.label_key, OLD.catalog, OLD.pct, OLD.starts_at, OLD.ends_at, OLD.seat_cap, OLD.source, OLD.reason_code, OLD.proposed_by_admin_id, OLD.proposed_at, OLD.payload_sha256) THEN
    RAISE EXCEPTION 'PRICE_CAMPAIGN_IMMUTABLE' USING ERRCODE = '23514'; END IF;
  IF NEW.status = OLD.status THEN
    IF (NEW.decided_by_admin_id, NEW.decided_at, NEW.decision_challenge_sha256, NEW.ended_at, NEW.closed_by_admin_id, NEW.closed_at, NEW.close_challenge_sha256)
       IS DISTINCT FROM
       (OLD.decided_by_admin_id, OLD.decided_at, OLD.decision_challenge_sha256, OLD.ended_at, OLD.closed_by_admin_id, OLD.closed_at, OLD.close_challenge_sha256) THEN
      RAISE EXCEPTION 'PRICE_CAMPAIGN_IMMUTABLE' USING ERRCODE = '23514'; END IF;
  ELSIF OLD.status = 'PROPOSED' AND NEW.status IN ('SCHEDULED', 'WITHDRAWN', 'REJECTED') THEN
    -- the decision is written here, and only here
    IF (NEW.ended_at, NEW.closed_by_admin_id, NEW.closed_at, NEW.close_challenge_sha256) IS DISTINCT FROM (OLD.ended_at, OLD.closed_by_admin_id, OLD.closed_at, OLD.close_challenge_sha256) THEN
      RAISE EXCEPTION 'PRICE_CAMPAIGN_IMMUTABLE' USING ERRCODE = '23514'; END IF;
  ELSIF OLD.status = 'SCHEDULED' AND NEW.status IN ('CANCELLED', 'ENDED') THEN
    -- the close is written here, and only here; the approver and the challenge they signed stay as they were
    IF (NEW.decided_by_admin_id, NEW.decided_at, NEW.decision_challenge_sha256) IS DISTINCT FROM (OLD.decided_by_admin_id, OLD.decided_at, OLD.decision_challenge_sha256) THEN
      RAISE EXCEPTION 'PRICE_CAMPAIGN_IMMUTABLE' USING ERRCODE = '23514'; END IF;
  ELSE
    RAISE EXCEPTION 'PRICE_CAMPAIGN_STATUS_TRANSITION' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_price_campaign_guard BEFORE UPDATE OR DELETE ON commerce.price_campaign FOR EACH ROW EXECUTE FUNCTION commerce.price_campaign_guard();

GRANT SELECT ON commerce.price_campaign TO app_core;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON commerce.price_campaign FROM app_core, PUBLIC;

-- 2. ------------------------------------------------------------------------------------------------------------------------------
ALTER TABLE commerce."order"
  ADD COLUMN campaign_id  uuid     REFERENCES commerce.price_campaign (id),
  ADD COLUMN campaign_pct smallint,
  ADD CONSTRAINT chk_order_campaign_pair CHECK ((campaign_id IS NULL) = (campaign_pct IS NULL)),
  ADD CONSTRAINT chk_order_campaign_pct CHECK (campaign_pct IS NULL OR campaign_pct BETWEEN 1 AND 90);
UPDATE commerce."order" SET campaign_id = '5eed0000-0000-4000-8000-00000000be7a', campaign_pct = 30 WHERE founding_beta_applied;
-- the bridge (dropped by 0033): the old flag and the new columns are one fact written in two places; a write that sets only one is refused
ALTER TABLE commerce."order" ADD CONSTRAINT chk_order_campaign_bridge CHECK (founding_beta_applied = (campaign_id IS NOT NULL));
CREATE INDEX idx_order_campaign ON commerce."order" (campaign_id) WHERE campaign_id IS NOT NULL;
-- the terms are frozen with the order: nothing (an app role, an ops tool, a defect) may move a seat or rewrite the percent the swap clawback reads. A test database's admin SQL switches this trigger off by name, never the roles.
CREATE FUNCTION commerce.order_campaign_freeze() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF (NEW.campaign_id, NEW.campaign_pct, NEW.founding_beta_applied) IS DISTINCT FROM (OLD.campaign_id, OLD.campaign_pct, OLD.founding_beta_applied) THEN
    RAISE EXCEPTION 'ORDER_CAMPAIGN_FROZEN' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_order_campaign_freeze BEFORE UPDATE OF campaign_id, campaign_pct, founding_beta_applied ON commerce."order" FOR EACH ROW EXECUTE FUNCTION commerce.order_campaign_freeze();

-- 3. ------------------------------------------------------------------------------------------------------------------------------
-- the campaign in force now (none, or one: the exclusion constraint allows no two)
CREATE FUNCTION commerce.active_campaign() RETURNS SETOF commerce.price_campaign
  LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT c.* FROM commerce.price_campaign c
   WHERE c.status IN ('SCHEDULED', 'ENDED') AND commerce.campaign_period(c.starts_at, c.ends_at, c.ended_at) @> pg_catalog.now()
   LIMIT 1 $$;

-- the seats a campaign holds: paid orders (a refunded one keeps its seat) and open ones; a cancelled, expired or failed unpaid order frees its seat
CREATE FUNCTION commerce.campaign_seats_taken(p_campaign uuid) RETURNS integer
  LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT pg_catalog.count(*)::integer FROM commerce."order" o
   WHERE o.campaign_id = p_campaign AND (o.paid_at IS NOT NULL OR o.status IN ('PENDING_PAYMENT', 'PENDING_PARENT')) $$;

REVOKE ALL ON FUNCTION commerce.campaign_period(timestamptz, timestamptz, timestamptz), commerce.price_campaign_guard(), commerce.order_campaign_freeze(), commerce.active_campaign(), commerce.campaign_seats_taken(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commerce.campaign_period(timestamptz, timestamptz, timestamptz), commerce.active_campaign(), commerce.campaign_seats_taken(uuid) TO app_core, ops_api;

RESET ROLE;

-- migrate:down
SET LOCAL ROLE migrator;
-- refused while a back-office campaign exists or an order carries a campaign other than the seed (the terms those orders were priced under would be dropped); scripts/db-rollback-preflights.mjs refuses the same state first
DO $guard$
BEGIN
  IF EXISTS (SELECT 1 FROM commerce.price_campaign WHERE source = 'BACKOFFICE') THEN
    RAISE EXCEPTION '0032_DOWN_BLOCKED_CAMPAIGN_HISTORY: back-office campaigns exist' USING ERRCODE = '55000'; END IF;
  IF EXISTS (SELECT 1 FROM commerce."order" WHERE campaign_id IS NOT NULL AND campaign_id <> '5eed0000-0000-4000-8000-00000000be7a') THEN
    RAISE EXCEPTION '0032_DOWN_BLOCKED_CAMPAIGN_ORDERS: orders priced under another campaign exist' USING ERRCODE = '55000'; END IF;
  -- the up recreates the seed as SCHEDULED and open-ended: a seed that was decided, ended or closed (the Founding Beta ended at the cutover) must not reopen at 30 %
  IF EXISTS (SELECT 1 FROM commerce.price_campaign WHERE id = '5eed0000-0000-4000-8000-00000000be7a' AND (status <> 'SCHEDULED' OR ended_at IS NOT NULL OR decided_at IS NOT NULL OR closed_at IS NOT NULL)) THEN
    RAISE EXCEPTION '0032_DOWN_BLOCKED_SEED_STATE: the Founding Beta seed has been ended or decided' USING ERRCODE = '55000'; END IF;
END $guard$;
DROP FUNCTION commerce.campaign_seats_taken(uuid), commerce.active_campaign();
DROP TRIGGER trg_order_campaign_freeze ON commerce."order";
DROP FUNCTION commerce.order_campaign_freeze();
DROP INDEX commerce.idx_order_campaign;
ALTER TABLE commerce."order"
  DROP CONSTRAINT chk_order_campaign_bridge, DROP CONSTRAINT chk_order_campaign_pct, DROP CONSTRAINT chk_order_campaign_pair,
  DROP COLUMN campaign_pct, DROP COLUMN campaign_id;
DROP TRIGGER trg_price_campaign_guard ON commerce.price_campaign;
DROP TABLE commerce.price_campaign;
DROP FUNCTION commerce.price_campaign_guard();
DROP FUNCTION commerce.campaign_period(timestamptz, timestamptz, timestamptz);
RESET ROLE;
