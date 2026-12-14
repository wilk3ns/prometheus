-- migrate:up
-- T7 M-P (ADR-S-T7-23 back-office price management). 0001-0027 are FROZEN. Additive except where named.
--   1  commerce.price_set: immutable rows (the three tier prices of one catalogue, when they take effect, who proposed and who decided). The catalogue's prices are no longer
--      read from commerce.catalog_price: that table stays as the frozen seed (its DML is revoked) and is copied into one SEED price set per catalogue. A catalogue's price list in force is
--      the SCHEDULED set with the greatest effective_from <= now() (commerce.active_price_set): derived, no flip job. Only the OPTION_C list is editable (the BETA list is frozen).
--   2  commerce."order".price_set_id pins every order to the list it was priced from (backfilled from catalog_used; a BEFORE INSERT trigger pins an insert that names none to the list in force).
--   3  definers price_set_propose / _withdraw / _reject / _approve / _cancel: one advisory lock for all price-set writes, the structural invariants, the payload hash of the signed step-up recomputed from the
--      stored row (what the admin signed is what is scheduled), four-eyes (decider <> proposer, except a SUPER_ADMIN's own proposal that takes effect >= 24 h later; otherwise >= 5 min after approval).
--      The margin proof is the domain's (price-policy.ts, ENG-T4 Gate 3): SQL cannot state it; the definers are granted to the ops-api only, which runs the domain proof first.
--   4  ops.role_permission seeds: PRICE_CATALOG_READ (FINANCE_ANALYST, OPS_MANAGER, SUPER_ADMIN), PRICE_CATALOG_WORK (FINANCE_ANALYST, SUPER_ADMIN), the step-up actions PRICE_SET_APPROVE and PRICE_SET_CANCEL (SUPER_ADMIN only, ceiling SUPER_ADMIN).
--   (The campaigns of ADR-S-T7-23a are 0029: they stack on this migration.)
SET LOCAL ROLE migrator;

-- 1. ------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE commerce.price_set (
  id                       uuid        NOT NULL PRIMARY KEY,
  catalog                  text        NOT NULL CHECK (catalog IN ('BETA_PRE_VAT', 'OPTION_C_VAT_INCLUSIVE')),
  t1_eur_cents             bigint      NOT NULL,
  t2_eur_cents             bigint      NOT NULL,
  t3_eur_cents             bigint      NOT NULL,
  effective_from           timestamptz NOT NULL,
  status                   text        NOT NULL CHECK (status IN ('PROPOSED', 'SCHEDULED', 'WITHDRAWN', 'REJECTED', 'CANCELLED')),
  source                   text        NOT NULL CHECK (source IN ('SEED', 'BACKOFFICE')),
  reason_code              text        NOT NULL CHECK (reason_code ~ '^[A-Z][A-Z0-9_]{2,63}$'),
  based_on_id              uuid        REFERENCES commerce.price_set (id),
  proposed_by_admin_id     uuid        REFERENCES ops.admin_user (id),
  proposed_at              timestamptz NOT NULL DEFAULT now(),
  decided_by_admin_id      uuid        REFERENCES ops.admin_user (id),
  decided_at               timestamptz,
  decision_challenge_sha256 char(64),
  payload_sha256           char(64)    NOT NULL,
  -- whole euros, in order, inside the bounds [ASSUMPTION: finance confirms 20..200 EUR], and two applications of the dearest tier reach the 115 EUR cart floor
  CONSTRAINT chk_ps_whole_euros CHECK (t1_eur_cents % 100 = 0 AND t2_eur_cents % 100 = 0 AND t3_eur_cents % 100 = 0),
  CONSTRAINT chk_ps_order CHECK (t1_eur_cents < t2_eur_cents AND t2_eur_cents < t3_eur_cents),
  CONSTRAINT chk_ps_bounds CHECK (t1_eur_cents >= 2000 AND t3_eur_cents <= 20000),
  CONSTRAINT chk_ps_min_cart CHECK (2 * t3_eur_cents >= 11500),
  CONSTRAINT chk_ps_source CHECK ((source = 'SEED') = (proposed_by_admin_id IS NULL)),
  CONSTRAINT chk_ps_decision CHECK ((decided_by_admin_id IS NULL) = (decided_at IS NULL))
);
CREATE UNIQUE INDEX uq_price_set_scheduled ON commerce.price_set (catalog, effective_from) WHERE status = 'SCHEDULED';
CREATE INDEX idx_price_set_catalog_time ON commerce.price_set (catalog, effective_from DESC);

INSERT INTO commerce.price_set (id, catalog, t1_eur_cents, t2_eur_cents, t3_eur_cents, effective_from, status, source, reason_code, payload_sha256)
SELECT gen_random_uuid(), p.catalog,
       max(p.price_eur_cents) FILTER (WHERE p.tier = 'T1'), max(p.price_eur_cents) FILTER (WHERE p.tier = 'T2'), max(p.price_eur_cents) FILTER (WHERE p.tier = 'T3'),
       '2026-01-01T00:00:00Z', 'SCHEDULED', 'SEED', 'SEED_CATALOG', repeat('0', 64)
  FROM commerce.catalog_price p GROUP BY p.catalog;

-- the table is immutable but for the decision of a proposal and the cancellation of a scheduled set: every other column is fixed at insert, a row is never deleted
CREATE FUNCTION commerce.price_set_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'PRICE_SET_IMMUTABLE' USING ERRCODE = '23514'; END IF;
  IF (NEW.id, NEW.catalog, NEW.t1_eur_cents, NEW.t2_eur_cents, NEW.t3_eur_cents, NEW.effective_from, NEW.source, NEW.reason_code, NEW.based_on_id,
      NEW.proposed_by_admin_id, NEW.proposed_at, NEW.payload_sha256)
     IS DISTINCT FROM
     (OLD.id, OLD.catalog, OLD.t1_eur_cents, OLD.t2_eur_cents, OLD.t3_eur_cents, OLD.effective_from, OLD.source, OLD.reason_code, OLD.based_on_id,
      OLD.proposed_by_admin_id, OLD.proposed_at, OLD.payload_sha256) THEN
    RAISE EXCEPTION 'PRICE_SET_IMMUTABLE' USING ERRCODE = '23514'; END IF;
  IF NOT (NEW.status = OLD.status
          OR (OLD.status = 'PROPOSED' AND NEW.status IN ('SCHEDULED', 'WITHDRAWN', 'REJECTED'))
          OR (OLD.status = 'SCHEDULED' AND NEW.status = 'CANCELLED')) THEN
    RAISE EXCEPTION 'PRICE_SET_STATUS_TRANSITION' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_price_set_guard BEFORE UPDATE OR DELETE ON commerce.price_set FOR EACH ROW EXECUTE FUNCTION commerce.price_set_guard();

GRANT SELECT ON commerce.price_set TO app_core;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON commerce.price_set FROM app_core, PUBLIC;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON commerce.catalog_price FROM app_core, PUBLIC;

-- the list in force: the SCHEDULED set with the greatest effective_from <= now(); NULL fields (no row) only for a catalogue that has no seed, which cannot happen
CREATE FUNCTION commerce.active_price_set(p_catalog text) RETURNS commerce.price_set
  LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT s.* FROM commerce.price_set s
   WHERE s.catalog = p_catalog AND s.status = 'SCHEDULED' AND s.effective_from <= pg_catalog.now()
   ORDER BY s.effective_from DESC LIMIT 1 $$;
REVOKE ALL ON FUNCTION commerce.active_price_set(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commerce.active_price_set(text) TO app_core, ops_api;

-- 2. ------------------------------------------------------------------------------------------------------------------------------
ALTER TABLE commerce."order" ADD COLUMN price_set_id uuid REFERENCES commerce.price_set (id);
UPDATE commerce."order" o SET price_set_id = (SELECT s.id FROM commerce.price_set s WHERE s.catalog = o.catalog_used AND s.source = 'SEED');
ALTER TABLE commerce."order" ALTER COLUMN price_set_id SET NOT NULL;
CREATE INDEX idx_order_price_set ON commerce."order" (price_set_id);

CREATE FUNCTION commerce.order_pin_price_set() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.price_set_id IS NULL THEN
    SELECT s.id INTO NEW.price_set_id FROM commerce.active_price_set(NEW.catalog_used) s;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_order_pin_price_set BEFORE INSERT ON commerce."order" FOR EACH ROW EXECUTE FUNCTION commerce.order_pin_price_set();

-- 3. ------------------------------------------------------------------------------------------------------------------------------
-- the JCS of what an approver signs: keys in code-point order, the instant in the ISO form the browser prints (millisecond precision, Z)
CREATE FUNCTION commerce.price_set_payload_sha(p_id uuid, p_t1 bigint, p_t2 bigint, p_t3 bigint, p_effective_from timestamptz) RETURNS char(64)
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.format(
    '{"effective_from":%s,"id":%s,"t1_eur_cents":%s,"t2_eur_cents":%s,"t3_eur_cents":%s}',
    pg_catalog.to_json(pg_catalog.to_char(p_effective_from AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text,
    pg_catalog.to_json(p_id::text)::text, p_t1::text, p_t2::text, p_t3::text), 'UTF8')), 'hex')::char(64) $$;

CREATE FUNCTION commerce.price_set_id_payload_sha(p_id uuid) RETURNS char(64)
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.format('{"id":%s}', pg_catalog.to_json(p_id::text)::text), 'UTF8')), 'hex')::char(64) $$;

-- the admin must be ACTIVE and hold the capability (ops.role_may reads the LIVE role sets)
CREATE FUNCTION commerce.price_admin_role(p_admin uuid, p_capability text) RETURNS text
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_role text;
BEGIN
  SELECT u.role INTO v_role FROM ops.admin_user u WHERE u.id = p_admin AND u.status = 'ACTIVE';
  IF v_role IS NULL OR NOT ops.role_may(v_role, p_capability) THEN
    RAISE EXCEPTION 'PRICE_ADMIN_ROLE' USING ERRCODE = '42501'; END IF;
  RETURN v_role;
END $$;

CREATE FUNCTION commerce.price_set_propose(p_admin uuid, p_id uuid, p_t1 bigint, p_t2 bigint, p_t3 bigint, p_effective_from timestamptz, p_reason_code text)
  RETURNS TABLE (set_id uuid, created boolean)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_sha char(64); v_active commerce.price_set; v_existing commerce.price_set;
BEGIN
  PERFORM commerce.price_admin_role(p_admin, 'PRICE_CATALOG_WORK');
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('commerce.price_set', 0));
  v_sha := commerce.price_set_payload_sha(p_id, p_t1, p_t2, p_t3, p_effective_from);
  SELECT * INTO v_existing FROM commerce.price_set s WHERE s.id = p_id;
  IF FOUND THEN
    IF v_existing.payload_sha256 = v_sha AND v_existing.proposed_by_admin_id = p_admin THEN RETURN QUERY SELECT p_id, false; RETURN; END IF;
    RAISE EXCEPTION 'PRICE_SET_ID_CONFLICT' USING ERRCODE = '23505'; END IF;
  IF p_effective_from <> pg_catalog.date_trunc('milliseconds', p_effective_from) THEN
    RAISE EXCEPTION 'PRICE_SET_INSTANT_PRECISION' USING ERRCODE = '22023'; END IF;
  IF p_effective_from <= pg_catalog.now() THEN RAISE EXCEPTION 'PRICE_SET_EFFECTIVE_TOO_SOON' USING ERRCODE = '22023'; END IF;
  SELECT * INTO v_active FROM commerce.active_price_set('OPTION_C_VAT_INCLUSIVE');
  -- at most 25% per tier per edit against the list in force [ASSUMPTION: finance confirms]
  IF pg_catalog.abs(p_t1 - v_active.t1_eur_cents) * 4 > v_active.t1_eur_cents
     OR pg_catalog.abs(p_t2 - v_active.t2_eur_cents) * 4 > v_active.t2_eur_cents
     OR pg_catalog.abs(p_t3 - v_active.t3_eur_cents) * 4 > v_active.t3_eur_cents THEN
    RAISE EXCEPTION 'PRICE_SET_MAX_STEP_25' USING ERRCODE = '22023'; END IF;
  INSERT INTO commerce.price_set (id, catalog, t1_eur_cents, t2_eur_cents, t3_eur_cents, effective_from, status, source, reason_code, based_on_id, proposed_by_admin_id, payload_sha256)
  VALUES (p_id, 'OPTION_C_VAT_INCLUSIVE', p_t1, p_t2, p_t3, p_effective_from, 'PROPOSED', 'BACKOFFICE', p_reason_code, v_active.id, p_admin, v_sha);
  RETURN QUERY SELECT p_id, true;
END $$;

CREATE FUNCTION commerce.price_set_withdraw(p_admin uuid, p_id uuid) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM commerce.price_admin_role(p_admin, 'PRICE_CATALOG_WORK');
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('commerce.price_set', 0));
  UPDATE commerce.price_set SET status = 'WITHDRAWN', decided_by_admin_id = p_admin, decided_at = pg_catalog.now()
   WHERE id = p_id AND status = 'PROPOSED' AND proposed_by_admin_id = p_admin;
  IF NOT FOUND THEN RAISE EXCEPTION 'PRICE_SET_STATE' USING ERRCODE = '42501'; END IF;
END $$;

CREATE FUNCTION commerce.price_set_reject(p_admin uuid, p_id uuid) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM commerce.price_admin_role(p_admin, 'PRICE_SET_APPROVE');
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('commerce.price_set', 0));
  UPDATE commerce.price_set SET status = 'REJECTED', decided_by_admin_id = p_admin, decided_at = pg_catalog.now()
   WHERE id = p_id AND status = 'PROPOSED';
  IF NOT FOUND THEN RAISE EXCEPTION 'PRICE_SET_STATE' USING ERRCODE = '42501'; END IF;
END $$;

CREATE FUNCTION commerce.price_set_approve(p_admin uuid, p_challenge_sha char(64), p_id uuid) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_role text; v_set commerce.price_set;
BEGIN
  v_role := commerce.price_admin_role(p_admin, 'PRICE_SET_APPROVE');
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('commerce.price_set', 0));
  SELECT * INTO v_set FROM commerce.price_set s WHERE s.id = p_id FOR UPDATE;
  IF NOT FOUND OR v_set.status <> 'PROPOSED' THEN RAISE EXCEPTION 'PRICE_SET_STATE' USING ERRCODE = '42501'; END IF;
  -- the signature is over exactly this row: the hash is recomputed from the stored prices and instant, never taken from the caller
  IF NOT EXISTS (SELECT 1 FROM ops.admin_webauthn_challenge c
                  WHERE c.challenge_sha256 = p_challenge_sha AND c.admin_user_id = p_admin AND c.purpose = 'STEP_UP' AND c.action_type = 'PRICE_SET_APPROVE'
                    AND c.payload_sha256 = commerce.price_set_payload_sha(v_set.id, v_set.t1_eur_cents, v_set.t2_eur_cents, v_set.t3_eur_cents, v_set.effective_from)
                    AND c.consumed_at = pg_catalog.now()) THEN
    RAISE EXCEPTION 'PRICE_SET_STEP_UP_MISSING' USING ERRCODE = '42501'; END IF;
  -- four-eyes: the decider is not the proposer, except a SUPER_ADMIN's own proposal that takes effect at least 24 h after the approval (the solo-founder case); otherwise 5 min of lead
  IF v_set.proposed_by_admin_id = p_admin THEN
    IF v_role <> 'SUPER_ADMIN' OR v_set.effective_from < pg_catalog.now() + INTERVAL '24 hours' THEN
      RAISE EXCEPTION 'PRICE_SET_SELF_APPROVAL_TOO_SOON' USING ERRCODE = '42501'; END IF;
  ELSIF v_set.effective_from < pg_catalog.now() + INTERVAL '5 minutes' THEN
    RAISE EXCEPTION 'PRICE_SET_EFFECTIVE_TOO_SOON' USING ERRCODE = '22023'; END IF;
  UPDATE commerce.price_set SET status = 'SCHEDULED', decided_by_admin_id = p_admin, decided_at = pg_catalog.now(), decision_challenge_sha256 = p_challenge_sha
   WHERE id = p_id;
END $$;

CREATE FUNCTION commerce.price_set_cancel(p_admin uuid, p_challenge_sha char(64), p_id uuid) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_set commerce.price_set;
BEGIN
  PERFORM commerce.price_admin_role(p_admin, 'PRICE_SET_CANCEL');
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('commerce.price_set', 0));
  SELECT * INTO v_set FROM commerce.price_set s WHERE s.id = p_id FOR UPDATE;
  IF NOT FOUND OR v_set.status <> 'SCHEDULED' OR v_set.source <> 'BACKOFFICE' OR v_set.effective_from <= pg_catalog.now() + INTERVAL '60 seconds' THEN
    RAISE EXCEPTION 'PRICE_SET_STATE' USING ERRCODE = '42501'; END IF;
  IF NOT EXISTS (SELECT 1 FROM ops.admin_webauthn_challenge c
                  WHERE c.challenge_sha256 = p_challenge_sha AND c.admin_user_id = p_admin AND c.purpose = 'STEP_UP' AND c.action_type = 'PRICE_SET_CANCEL'
                    AND c.payload_sha256 = commerce.price_set_id_payload_sha(p_id) AND c.consumed_at = pg_catalog.now()) THEN
    RAISE EXCEPTION 'PRICE_SET_STEP_UP_MISSING' USING ERRCODE = '42501'; END IF;
  UPDATE commerce.price_set SET status = 'CANCELLED', decided_by_admin_id = p_admin, decided_at = pg_catalog.now(), decision_challenge_sha256 = p_challenge_sha WHERE id = p_id;
END $$;

REVOKE ALL ON FUNCTION commerce.price_set_guard(), commerce.order_pin_price_set(), commerce.price_set_payload_sha(uuid, bigint, bigint, bigint, timestamptz),
  commerce.price_set_id_payload_sha(uuid), commerce.price_admin_role(uuid, text),
  commerce.price_set_propose(uuid, uuid, bigint, bigint, bigint, timestamptz, text), commerce.price_set_withdraw(uuid, uuid), commerce.price_set_reject(uuid, uuid),
  commerce.price_set_approve(uuid, char, uuid), commerce.price_set_cancel(uuid, char, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commerce.price_set_payload_sha(uuid, bigint, bigint, bigint, timestamptz), commerce.price_set_id_payload_sha(uuid),
  commerce.price_set_propose(uuid, uuid, bigint, bigint, bigint, timestamptz, text), commerce.price_set_withdraw(uuid, uuid), commerce.price_set_reject(uuid, uuid),
  commerce.price_set_approve(uuid, char, uuid), commerce.price_set_cancel(uuid, char, uuid) TO ops_api;

-- 4. ------------------------------------------------------------------------------------------------------------------------------
INSERT INTO ops.role_permission (capability, kind, roles, default_roles, ceiling) VALUES
  ('PRICE_CATALOG_READ',  'ROUTE',          '{FINANCE_ANALYST,OPS_MANAGER,SUPER_ADMIN}', '{FINANCE_ANALYST,OPS_MANAGER,SUPER_ADMIN}',
     '{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}'),
  ('PRICE_CATALOG_WORK',  'ROUTE',          '{FINANCE_ANALYST,SUPER_ADMIN}', '{FINANCE_ANALYST,SUPER_ADMIN}',
     '{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}'),
  ('PRICE_SET_APPROVE',   'STEP_UP_ACTION', '{SUPER_ADMIN}', '{SUPER_ADMIN}', '{SUPER_ADMIN}'),
  ('PRICE_SET_CANCEL',    'STEP_UP_ACTION', '{SUPER_ADMIN}', '{SUPER_ADMIN}', '{SUPER_ADMIN}');
-- lock L10: the price decision is the Super Admin's alone, whatever the founder edits (the same kind of CHECK as the other locks)
ALTER TABLE ops.role_permission ADD CONSTRAINT chk_rp_lock_price_decision
  CHECK (capability NOT IN ('PRICE_SET_APPROVE', 'PRICE_SET_CANCEL') OR ceiling = '{SUPER_ADMIN}'::text[]);

RESET ROLE;

-- migrate:down
SET LOCAL ROLE migrator;
-- refused while a back-office price set exists (the proposals, decisions and approver evidence would be dropped) or the new capabilities were ever re-granted; scripts/db-rollback-preflights.mjs refuses the same state first
DO $guard$
BEGIN
  IF EXISTS (SELECT 1 FROM commerce.price_set WHERE source = 'BACKOFFICE') THEN
    RAISE EXCEPTION '0028_DOWN_BLOCKED_PRICE_SET_HISTORY: back-office price sets exist' USING ERRCODE = '55000'; END IF;
  IF EXISTS (SELECT 1 FROM ops.role_permission_change WHERE capability IN ('PRICE_CATALOG_READ', 'PRICE_CATALOG_WORK', 'PRICE_SET_APPROVE', 'PRICE_SET_CANCEL')) THEN
    RAISE EXCEPTION '0028_DOWN_BLOCKED_RBAC_HISTORY' USING ERRCODE = '23514'; END IF;
END $guard$;
ALTER TABLE ops.role_permission DROP CONSTRAINT chk_rp_lock_price_decision;
DELETE FROM ops.role_permission WHERE capability IN ('PRICE_CATALOG_READ', 'PRICE_CATALOG_WORK', 'PRICE_SET_APPROVE', 'PRICE_SET_CANCEL');
DROP FUNCTION commerce.price_set_cancel(uuid, char, uuid), commerce.price_set_approve(uuid, char, uuid), commerce.price_set_reject(uuid, uuid),
  commerce.price_set_withdraw(uuid, uuid), commerce.price_set_propose(uuid, uuid, bigint, bigint, bigint, timestamptz, text),
  commerce.price_admin_role(uuid, text), commerce.price_set_id_payload_sha(uuid), commerce.price_set_payload_sha(uuid, bigint, bigint, bigint, timestamptz);
DROP TRIGGER trg_order_pin_price_set ON commerce."order";
DROP FUNCTION commerce.order_pin_price_set();
ALTER TABLE commerce."order" DROP COLUMN price_set_id;
DROP FUNCTION commerce.active_price_set(text);
GRANT INSERT, UPDATE, DELETE ON commerce.catalog_price TO app_core;
DROP TABLE commerce.price_set;
DROP FUNCTION commerce.price_set_guard();
RESET ROLE;
