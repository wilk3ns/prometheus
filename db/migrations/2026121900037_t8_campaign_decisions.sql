-- migrate:up
-- T8 P10 (ENG-T8 ADR-S-T8-10 Campaign R5, A1 H-7 / S-1, TECH_CONSULT D-1). 0001-0036 are FROZEN.
--   1  commerce.price_campaign_guard, replaced: a decision (SCHEDULED / REJECTED) names who, when and the signed challenge; a close (CANCELLED / ENDED) names who, when and the challenge; an ENDED row ends
--      at now() (never at a chosen future instant, which would keep serving it); the SEED row (the Founding Beta) only ever ENDs.
--   2  the two payload hashes of what a SUPER_ADMIN signs (JCS, keys in code-point order, instants in ISO milliseconds Z): the approve payload (the terms) and the id-only payload.
--   3  definers campaign_propose / _withdraw / _reject / _approve / _cancel / _end, EXECUTE to ops_api only. Lock order inside each: advisory commerce.price_set -> advisory commerce.price_campaign ->
--      the row (FOR NO KEY UPDATE: the order insert takes FOR KEY SHARE on the row through its foreign key while it holds the seat lock, and FOR UPDATE would close an AB-BA with END) ->
--      (END only) the seat leaf lock commerce.price_campaign:<id>. Every step-up is verified against the payload hash RECOMPUTED from the stored row, not only against the action.
--   4  ops.role_permission rows of the seven campaign capabilities; chk_rp_lock_campaign_decision (lock L10): the decisions are the SUPER_ADMIN's alone.
--   5  commerce.api_unlock_dispute_swap: the leg predicate is corrected (a leg WITHOUT payment_intent_id made the value NULL, not true, so the malformed leg was accepted).
-- The margin proof and the copy gate are the domain's (campaign-policy.ts); SQL cannot state them. The definers are granted to the ops-api only, which runs the proof under the same advisory lock first.
SET LOCAL ROLE migrator;

-- 1. ------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION commerce.price_campaign_guard() RETURNS trigger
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
    IF NEW.status IN ('SCHEDULED', 'REJECTED') AND (NEW.decided_by_admin_id IS NULL OR NEW.decided_at IS NULL OR NEW.decision_challenge_sha256 IS NULL) THEN
      RAISE EXCEPTION 'PRICE_CAMPAIGN_DECISION_INCOMPLETE' USING ERRCODE = '23514'; END IF;
  ELSIF OLD.status = 'SCHEDULED' AND NEW.status IN ('CANCELLED', 'ENDED') THEN
    -- the close is written here, and only here; the approver and the challenge they signed stay as they were
    IF (NEW.decided_by_admin_id, NEW.decided_at, NEW.decision_challenge_sha256) IS DISTINCT FROM (OLD.decided_by_admin_id, OLD.decided_at, OLD.decision_challenge_sha256) THEN
      RAISE EXCEPTION 'PRICE_CAMPAIGN_IMMUTABLE' USING ERRCODE = '23514'; END IF;
    IF NEW.closed_by_admin_id IS NULL OR NEW.closed_at IS NULL OR NEW.close_challenge_sha256 IS NULL THEN
      RAISE EXCEPTION 'PRICE_CAMPAIGN_DECISION_INCOMPLETE' USING ERRCODE = '23514'; END IF;
    IF NEW.status = 'ENDED' AND NEW.ended_at IS DISTINCT FROM pg_catalog.now() THEN
      RAISE EXCEPTION 'PRICE_CAMPAIGN_ENDED_AT' USING ERRCODE = '23514'; END IF;
    IF OLD.source = 'SEED' AND NEW.status <> 'ENDED' THEN
      RAISE EXCEPTION 'CAMPAIGN_BETA_TERMS_FIXED' USING ERRCODE = '23514'; END IF;
  ELSE
    RAISE EXCEPTION 'PRICE_CAMPAIGN_STATUS_TRANSITION' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END $$;

-- 2. ------------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION commerce.campaign_payload_sha(p_id uuid, p_code text, p_pct integer, p_starts timestamptz, p_ends timestamptz, p_seat_cap integer) RETURNS char(64)
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.format(
    '{"code":%s,"ends_at":%s,"id":%s,"percent":%s,"seat_cap":%s,"starts_at":%s}',
    pg_catalog.to_json(p_code)::text,
    COALESCE(pg_catalog.to_json(pg_catalog.to_char(p_ends AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text, 'null'),
    pg_catalog.to_json(p_id::text)::text,
    p_pct::text,
    COALESCE(p_seat_cap::text, 'null'),
    pg_catalog.to_json(pg_catalog.to_char(p_starts AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text), 'UTF8')), 'hex')::char(64) $$;

CREATE FUNCTION commerce.campaign_id_payload_sha(p_id uuid) RETURNS char(64)
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.format('{"id":%s}', pg_catalog.to_json(p_id::text)::text), 'UTF8')), 'hex')::char(64) $$;

-- 3. ------------------------------------------------------------------------------------------------------------------------------
-- the admin must be ACTIVE and hold the capability (ops.role_may reads the LIVE role sets)
CREATE FUNCTION commerce.campaign_admin_role(p_admin uuid, p_capability text) RETURNS text
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_role text;
BEGIN
  SELECT u.role INTO v_role FROM ops.admin_user u WHERE u.id = p_admin AND u.status = 'ACTIVE';
  IF v_role IS NULL OR NOT ops.role_may(v_role, p_capability) THEN
    RAISE EXCEPTION 'CAMPAIGN_ROLE' USING ERRCODE = '42501'; END IF;
  RETURN v_role;
END $$;

-- the two decision locks, in their one order (the same first lock as every price-set definer: a price list and a campaign are proven against each other)
CREATE FUNCTION commerce.campaign_decision_locks() RETURNS void
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('commerce.price_set', 0));
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('commerce.price_campaign', 0));
END $$;

-- the signed step-up of this transaction, bound to this admin, this action AND this payload
CREATE FUNCTION commerce.campaign_assert_step_up(p_admin uuid, p_challenge_sha char(64), p_action text, p_payload_sha char(64)) RETURNS void
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM ops.admin_webauthn_challenge c
                  WHERE c.challenge_sha256 = p_challenge_sha AND c.admin_user_id = p_admin AND c.purpose = 'STEP_UP'
                    AND c.action_type = p_action AND c.payload_sha256 = p_payload_sha AND c.consumed_at = pg_catalog.now()) THEN
    RAISE EXCEPTION 'CAMPAIGN_STEP_UP_MISSING' USING ERRCODE = '42501'; END IF;
END $$;

-- the row under decision, locked; unknown is its own answer, and the SEED terms are fixed (only END touches it)
CREATE FUNCTION commerce.campaign_lock_row(p_id uuid, p_end boolean) RETURNS commerce.price_campaign
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_row commerce.price_campaign;
BEGIN
  SELECT * INTO v_row FROM commerce.price_campaign c WHERE c.id = p_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'CAMPAIGN_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  IF v_row.source = 'SEED' AND NOT p_end THEN RAISE EXCEPTION 'CAMPAIGN_BETA_TERMS_FIXED' USING ERRCODE = '42501'; END IF;
  RETURN v_row;
END $$;

CREATE FUNCTION commerce.campaign_propose(p_admin uuid, p_id uuid, p_code text, p_label_key text, p_catalog text, p_pct integer, p_starts timestamptz, p_ends timestamptz, p_seat_cap integer, p_reason text)
  RETURNS TABLE (created boolean)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_sha char(64); v_existing commerce.price_campaign;
BEGIN
  PERFORM commerce.campaign_admin_role(p_admin, 'CAMPAIGN_PROPOSE');
  PERFORM commerce.campaign_decision_locks();
  v_sha := commerce.campaign_payload_sha(p_id, p_code, p_pct, p_starts, p_ends, p_seat_cap);
  SELECT * INTO v_existing FROM commerce.price_campaign c WHERE c.id = p_id;
  IF FOUND THEN
    IF v_existing.payload_sha256 = v_sha AND v_existing.label_key = p_label_key AND v_existing.catalog = p_catalog AND v_existing.reason_code = p_reason
       AND v_existing.proposed_by_admin_id = p_admin THEN RETURN QUERY SELECT false; RETURN; END IF;
    RAISE EXCEPTION 'CAMPAIGN_ID_CONFLICT' USING ERRCODE = '23505'; END IF;
  IF p_catalog = 'BETA_PRE_VAT' THEN RAISE EXCEPTION 'CAMPAIGN_BETA_TERMS_FIXED' USING ERRCODE = '42501'; END IF;
  IF p_starts <> pg_catalog.date_trunc('milliseconds', p_starts) OR (p_ends IS NOT NULL AND p_ends <> pg_catalog.date_trunc('milliseconds', p_ends)) THEN
    RAISE EXCEPTION 'CAMPAIGN_INSTANT_PRECISION' USING ERRCODE = '22023'; END IF;
  IF p_starts <= pg_catalog.now() THEN RAISE EXCEPTION 'CAMPAIGN_EFFECTIVE_TOO_SOON' USING ERRCODE = '22023'; END IF;
  INSERT INTO commerce.price_campaign (id, code, label_key, catalog, pct, starts_at, ends_at, seat_cap, status, source, reason_code, proposed_by_admin_id, payload_sha256)
  VALUES (p_id, p_code, p_label_key, p_catalog, p_pct, p_starts, p_ends, p_seat_cap, 'PROPOSED', 'BACKOFFICE', p_reason, p_admin, v_sha);
  RETURN QUERY SELECT true;
END $$;

CREATE FUNCTION commerce.campaign_withdraw(p_admin uuid, p_id uuid) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_row commerce.price_campaign;
BEGIN
  PERFORM commerce.campaign_admin_role(p_admin, 'CAMPAIGN_WITHDRAW');
  PERFORM commerce.campaign_decision_locks();
  v_row := commerce.campaign_lock_row(p_id, false);
  IF v_row.status <> 'PROPOSED' OR v_row.proposed_by_admin_id IS DISTINCT FROM p_admin THEN RAISE EXCEPTION 'CAMPAIGN_STATE' USING ERRCODE = '42501'; END IF;
  UPDATE commerce.price_campaign SET status = 'WITHDRAWN', decided_by_admin_id = p_admin, decided_at = pg_catalog.now() WHERE id = p_id;
END $$;

CREATE FUNCTION commerce.campaign_reject(p_admin uuid, p_challenge_sha char(64), p_id uuid) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_row commerce.price_campaign;
BEGIN
  PERFORM commerce.campaign_admin_role(p_admin, 'CAMPAIGN_REJECT');
  PERFORM commerce.campaign_decision_locks();
  v_row := commerce.campaign_lock_row(p_id, false);
  IF v_row.status <> 'PROPOSED' THEN RAISE EXCEPTION 'CAMPAIGN_STATE' USING ERRCODE = '42501'; END IF;
  PERFORM commerce.campaign_assert_step_up(p_admin, p_challenge_sha, 'CAMPAIGN_REJECT', commerce.campaign_id_payload_sha(p_id));
  UPDATE commerce.price_campaign SET status = 'REJECTED', decided_by_admin_id = p_admin, decided_at = pg_catalog.now(), decision_challenge_sha256 = p_challenge_sha WHERE id = p_id;
END $$;

CREATE FUNCTION commerce.campaign_approve(p_admin uuid, p_challenge_sha char(64), p_id uuid) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_role text; v_row commerce.price_campaign;
BEGIN
  v_role := commerce.campaign_admin_role(p_admin, 'CAMPAIGN_APPROVE');
  PERFORM commerce.campaign_decision_locks();
  v_row := commerce.campaign_lock_row(p_id, false);
  IF v_row.status <> 'PROPOSED' THEN RAISE EXCEPTION 'CAMPAIGN_STATE' USING ERRCODE = '42501'; END IF;
  -- the signature is over exactly this row: the hash is recomputed from the stored terms, never taken from the caller
  PERFORM commerce.campaign_assert_step_up(p_admin, p_challenge_sha, 'CAMPAIGN_APPROVE',
    commerce.campaign_payload_sha(v_row.id, v_row.code, v_row.pct, v_row.starts_at, v_row.ends_at, v_row.seat_cap));
  -- four-eyes: the decider is not the proposer, except a SUPER_ADMIN's own proposal that starts at least 24 h after the approval; otherwise 5 min of lead
  IF v_row.proposed_by_admin_id = p_admin THEN
    IF v_role <> 'SUPER_ADMIN' OR v_row.starts_at < pg_catalog.now() + INTERVAL '24 hours' THEN
      RAISE EXCEPTION 'CAMPAIGN_SELF_APPROVAL_TOO_SOON' USING ERRCODE = '42501'; END IF;
  ELSIF v_row.starts_at < pg_catalog.now() + INTERVAL '5 minutes' THEN
    RAISE EXCEPTION 'CAMPAIGN_EFFECTIVE_TOO_SOON' USING ERRCODE = '22023'; END IF;
  -- an overlap with a scheduled or ended campaign is refused by ex_pc_one_at_a_time (23P01)
  UPDATE commerce.price_campaign SET status = 'SCHEDULED', decided_by_admin_id = p_admin, decided_at = pg_catalog.now(), decision_challenge_sha256 = p_challenge_sha WHERE id = p_id;
END $$;

CREATE FUNCTION commerce.campaign_cancel(p_admin uuid, p_challenge_sha char(64), p_id uuid) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_row commerce.price_campaign;
BEGIN
  PERFORM commerce.campaign_admin_role(p_admin, 'CAMPAIGN_CANCEL');
  PERFORM commerce.campaign_decision_locks();
  v_row := commerce.campaign_lock_row(p_id, false);
  IF v_row.status <> 'SCHEDULED' OR v_row.starts_at <= pg_catalog.now() + INTERVAL '60 seconds' THEN RAISE EXCEPTION 'CAMPAIGN_STATE' USING ERRCODE = '42501'; END IF;
  PERFORM commerce.campaign_assert_step_up(p_admin, p_challenge_sha, 'CAMPAIGN_CANCEL', commerce.campaign_id_payload_sha(p_id));
  UPDATE commerce.price_campaign SET status = 'CANCELLED', closed_by_admin_id = p_admin, closed_at = pg_catalog.now(), close_challenge_sha256 = p_challenge_sha WHERE id = p_id;
END $$;

CREATE FUNCTION commerce.campaign_end(p_admin uuid, p_challenge_sha char(64), p_id uuid) RETURNS timestamptz
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_row commerce.price_campaign;
BEGIN
  PERFORM commerce.campaign_admin_role(p_admin, 'CAMPAIGN_END');
  PERFORM commerce.campaign_decision_locks();
  v_row := commerce.campaign_lock_row(p_id, true);
  IF v_row.status <> 'SCHEDULED' OR v_row.starts_at > pg_catalog.now() THEN RAISE EXCEPTION 'CAMPAIGN_STATE' USING ERRCODE = '42501'; END IF;
  PERFORM commerce.campaign_assert_step_up(p_admin, p_challenge_sha, 'CAMPAIGN_END', commerce.campaign_id_payload_sha(p_id));
  -- the seat leaf lock: an order create or a late payment holding it finishes first, one that waits reads the ended row
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('commerce.price_campaign:' || p_id::text, 0));
  UPDATE commerce.price_campaign SET status = 'ENDED', ended_at = pg_catalog.now(), closed_by_admin_id = p_admin, closed_at = pg_catalog.now(), close_challenge_sha256 = p_challenge_sha WHERE id = p_id;
  RETURN pg_catalog.now();
END $$;

REVOKE ALL ON FUNCTION commerce.campaign_payload_sha(uuid, text, integer, timestamptz, timestamptz, integer), commerce.campaign_id_payload_sha(uuid), commerce.campaign_admin_role(uuid, text),
  commerce.campaign_decision_locks(), commerce.campaign_assert_step_up(uuid, char, text, char), commerce.campaign_lock_row(uuid, boolean),
  commerce.campaign_propose(uuid, uuid, text, text, text, integer, timestamptz, timestamptz, integer, text), commerce.campaign_withdraw(uuid, uuid), commerce.campaign_reject(uuid, char, uuid),
  commerce.campaign_approve(uuid, char, uuid), commerce.campaign_cancel(uuid, char, uuid), commerce.campaign_end(uuid, char, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commerce.campaign_payload_sha(uuid, text, integer, timestamptz, timestamptz, integer), commerce.campaign_id_payload_sha(uuid),
  commerce.campaign_propose(uuid, uuid, text, text, text, integer, timestamptz, timestamptz, integer, text), commerce.campaign_withdraw(uuid, uuid), commerce.campaign_reject(uuid, char, uuid),
  commerce.campaign_approve(uuid, char, uuid), commerce.campaign_cancel(uuid, char, uuid), commerce.campaign_end(uuid, char, uuid) TO ops_api;

-- 4. ------------------------------------------------------------------------------------------------------------------------------
INSERT INTO ops.role_permission (capability, kind, roles, default_roles, ceiling) VALUES
  ('CAMPAIGN_READ',     'ROUTE',          '{FINANCE_ANALYST,OPS_MANAGER,SUPER_ADMIN}', '{FINANCE_ANALYST,OPS_MANAGER,SUPER_ADMIN}',
     '{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}'),
  ('CAMPAIGN_PROPOSE',  'ROUTE',          '{FINANCE_ANALYST,SUPER_ADMIN}', '{FINANCE_ANALYST,SUPER_ADMIN}',
     '{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}'),
  ('CAMPAIGN_WITHDRAW', 'ROUTE',          '{FINANCE_ANALYST,SUPER_ADMIN}', '{FINANCE_ANALYST,SUPER_ADMIN}',
     '{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}'),
  ('CAMPAIGN_REJECT',   'STEP_UP_ACTION', '{SUPER_ADMIN}', '{SUPER_ADMIN}', '{SUPER_ADMIN}'),
  ('CAMPAIGN_APPROVE',  'STEP_UP_ACTION', '{SUPER_ADMIN}', '{SUPER_ADMIN}', '{SUPER_ADMIN}'),
  ('CAMPAIGN_CANCEL',   'STEP_UP_ACTION', '{SUPER_ADMIN}', '{SUPER_ADMIN}', '{SUPER_ADMIN}'),
  ('CAMPAIGN_END',      'STEP_UP_ACTION', '{SUPER_ADMIN}', '{SUPER_ADMIN}', '{SUPER_ADMIN}');
-- lock L10: what a student pays is the Super Admin's decision alone, whatever the founder edits
ALTER TABLE ops.role_permission ADD CONSTRAINT chk_rp_lock_campaign_decision
  CHECK (capability NOT IN ('CAMPAIGN_REJECT', 'CAMPAIGN_APPROVE', 'CAMPAIGN_CANCEL', 'CAMPAIGN_END') OR ceiling = '{SUPER_ADMIN}'::text[]);

-- 5. ------------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION commerce.api_unlock_dispute_swap(p_admin uuid, p_application uuid) RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_role text;
  v_item_order uuid;
  v_legs jsonb;
  v_leg jsonb;
  v_orders uuid[];
  v_pis text[] := ARRAY[]::text[];
  v_ids uuid[];
  v_cleared integer;
BEGIN
  SELECT u.role INTO v_role FROM ops.admin_user u WHERE u.id = p_admin AND u.status = 'ACTIVE';
  IF v_role IS NULL OR NOT ops.role_may(v_role, 'APPLICATION_OPS_WORK') THEN
    RAISE EXCEPTION 'DISPUTE_UNLOCK_ROLE' USING ERRCODE = '42501'; END IF;
  PERFORM commerce.assert_l0_held();
  SELECT i.order_id, i.source_payment_legs_json INTO v_item_order, v_legs
    FROM apps.application a JOIN commerce.order_item i ON i.id = a.order_item_id WHERE a.id = p_application;
  IF NOT FOUND THEN RAISE EXCEPTION 'APPLICATION_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  IF pg_catalog.jsonb_typeof(v_legs) IS DISTINCT FROM 'array' THEN RETURN 0; END IF;
  v_orders := ARRAY[v_item_order];
  FOR v_leg IN SELECT e FROM pg_catalog.jsonb_array_elements(v_legs) e LOOP
    IF pg_catalog.jsonb_typeof(v_leg) IS DISTINCT FROM 'object'
       OR pg_catalog.jsonb_typeof(v_leg -> 'order_id') IS DISTINCT FROM 'string'
       OR (pg_catalog.jsonb_typeof(v_leg -> 'payment_intent_id') IS DISTINCT FROM 'string'
           AND pg_catalog.jsonb_typeof(v_leg -> 'payment_intent_id') IS DISTINCT FROM 'null')
       OR pg_catalog.jsonb_typeof(v_leg -> 'card_cents') IS DISTINCT FROM 'number' THEN
      RETURN 0;
    END IF;
    -- parity with parseLegs (reviewer P2 M-7): card_cents is a non-negative SAFE integer (Number.isSafeInteger)
    IF (v_leg ->> 'card_cents')::numeric < 0 OR (v_leg ->> 'card_cents')::numeric <> pg_catalog.trunc((v_leg ->> 'card_cents')::numeric)
       OR (v_leg ->> 'card_cents')::numeric > 9007199254740991 THEN
      RETURN 0;
    END IF;
    v_orders := v_orders || (v_leg ->> 'order_id')::uuid;
    IF v_leg ->> 'payment_intent_id' IS NOT NULL THEN v_pis := v_pis || (v_leg ->> 'payment_intent_id'); END IF;
  END LOOP;
  SELECT pg_catalog.array_agg(DISTINCT x ORDER BY x) INTO v_orders FROM pg_catalog.unnest(v_orders) x;
  -- L2 (re-entrant: the caller's lock set holds them already), ascending; then L6, ascending
  PERFORM 1 FROM commerce."order" o WHERE o.id = ANY (v_orders) ORDER BY o.id FOR UPDATE;
  SELECT pg_catalog.array_agg(c.id ORDER BY c.id) INTO v_ids FROM (
    SELECT s.id FROM commerce.settlement_obligation s
     WHERE s.kind = 'DISPUTE' AND s.dispute_status = 'won' AND s.chargeback_activated_at IS NOT NULL AND s.swap_unlocked_at IS NULL
       AND (s.order_id = ANY (v_orders) OR s.payment_intent_id = ANY (v_pis))
     ORDER BY s.id FOR UPDATE) c;
  IF v_ids IS NULL THEN RETURN 0; END IF;
  UPDATE commerce.settlement_obligation SET swap_unlocked_at = pg_catalog.now() WHERE id = ANY (v_ids);
  GET DIAGNOSTICS v_cleared = ROW_COUNT;
  -- the ONE definition of "disputed" (domain: lineageDisputedIn): any other dispute of the lineage still locks it
  IF EXISTS (SELECT 1 FROM commerce."order" o WHERE o.id = ANY (v_orders) AND o.status = 'DISPUTED')
     OR EXISTS (SELECT 1 FROM commerce.settlement_obligation s
                 WHERE s.kind = 'DISPUTE' AND (s.order_id = ANY (v_orders) OR s.payment_intent_id = ANY (v_pis))
                   AND (s.dispute_status IS NULL
                        OR s.dispute_status IN ('needs_response', 'under_review', 'warning_needs_response', 'warning_under_review', 'lost')
                        OR (s.dispute_status = 'won' AND s.chargeback_activated_at IS NOT NULL AND s.swap_unlocked_at IS NULL))) THEN
    RAISE EXCEPTION 'DISPUTE_STILL_OPEN' USING ERRCODE = '55000'; END IF;
  RETURN v_cleared;
END $$;

RESET ROLE;

-- migrate:down
SET LOCAL ROLE migrator;
-- refused while a back-office campaign exists or the seed left SCHEDULED (the rule of 0032: the down below must not strand decisions it can no longer make); scripts/db-rollback-preflights.mjs refuses the same state first
DO $guard$
BEGIN
  IF EXISTS (SELECT 1 FROM commerce.price_campaign WHERE source = 'BACKOFFICE') THEN
    RAISE EXCEPTION '0037_DOWN_BLOCKED_CAMPAIGN_HISTORY: back-office campaigns exist' USING ERRCODE = '55000'; END IF;
  IF EXISTS (SELECT 1 FROM commerce.price_campaign WHERE id = '5eed0000-0000-4000-8000-00000000be7a' AND (status <> 'SCHEDULED' OR ended_at IS NOT NULL OR decided_at IS NOT NULL OR closed_at IS NOT NULL)) THEN
    RAISE EXCEPTION '0037_DOWN_BLOCKED_SEED_STATE: the Founding Beta seed has been ended or decided' USING ERRCODE = '55000'; END IF;
  IF EXISTS (SELECT 1 FROM ops.role_permission_change WHERE capability IN ('CAMPAIGN_READ', 'CAMPAIGN_PROPOSE', 'CAMPAIGN_WITHDRAW', 'CAMPAIGN_REJECT', 'CAMPAIGN_APPROVE', 'CAMPAIGN_CANCEL', 'CAMPAIGN_END')) THEN
    RAISE EXCEPTION '0037_DOWN_BLOCKED_RBAC_HISTORY' USING ERRCODE = '23514'; END IF;
END $guard$;

CREATE OR REPLACE FUNCTION commerce.api_unlock_dispute_swap(p_admin uuid, p_application uuid) RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_role text;
  v_item_order uuid;
  v_legs jsonb;
  v_leg jsonb;
  v_orders uuid[];
  v_pis text[] := ARRAY[]::text[];
  v_ids uuid[];
  v_cleared integer;
BEGIN
  SELECT u.role INTO v_role FROM ops.admin_user u WHERE u.id = p_admin AND u.status = 'ACTIVE';
  IF v_role IS NULL OR NOT ops.role_may(v_role, 'APPLICATION_OPS_WORK') THEN
    RAISE EXCEPTION 'DISPUTE_UNLOCK_ROLE' USING ERRCODE = '42501'; END IF;
  PERFORM commerce.assert_l0_held();
  SELECT i.order_id, i.source_payment_legs_json INTO v_item_order, v_legs
    FROM apps.application a JOIN commerce.order_item i ON i.id = a.order_item_id WHERE a.id = p_application;
  IF NOT FOUND THEN RAISE EXCEPTION 'APPLICATION_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  IF pg_catalog.jsonb_typeof(v_legs) IS DISTINCT FROM 'array' THEN RETURN 0; END IF;
  v_orders := ARRAY[v_item_order];
  FOR v_leg IN SELECT e FROM pg_catalog.jsonb_array_elements(v_legs) e LOOP
    IF pg_catalog.jsonb_typeof(v_leg) IS DISTINCT FROM 'object'
       OR pg_catalog.jsonb_typeof(v_leg -> 'order_id') IS DISTINCT FROM 'string'
       OR pg_catalog.jsonb_typeof(v_leg -> 'payment_intent_id') NOT IN ('string', 'null')
       OR pg_catalog.jsonb_typeof(v_leg -> 'card_cents') IS DISTINCT FROM 'number' THEN
      RETURN 0;
    END IF;
    -- parity with parseLegs (reviewer P2 M-7): card_cents is a non-negative SAFE integer (Number.isSafeInteger)
    IF (v_leg ->> 'card_cents')::numeric < 0 OR (v_leg ->> 'card_cents')::numeric <> pg_catalog.trunc((v_leg ->> 'card_cents')::numeric)
       OR (v_leg ->> 'card_cents')::numeric > 9007199254740991 THEN
      RETURN 0;
    END IF;
    v_orders := v_orders || (v_leg ->> 'order_id')::uuid;
    IF v_leg ->> 'payment_intent_id' IS NOT NULL THEN v_pis := v_pis || (v_leg ->> 'payment_intent_id'); END IF;
  END LOOP;
  SELECT pg_catalog.array_agg(DISTINCT x ORDER BY x) INTO v_orders FROM pg_catalog.unnest(v_orders) x;
  -- L2 (re-entrant: the caller's lock set holds them already), ascending; then L6, ascending
  PERFORM 1 FROM commerce."order" o WHERE o.id = ANY (v_orders) ORDER BY o.id FOR UPDATE;
  SELECT pg_catalog.array_agg(c.id ORDER BY c.id) INTO v_ids FROM (
    SELECT s.id FROM commerce.settlement_obligation s
     WHERE s.kind = 'DISPUTE' AND s.dispute_status = 'won' AND s.chargeback_activated_at IS NOT NULL AND s.swap_unlocked_at IS NULL
       AND (s.order_id = ANY (v_orders) OR s.payment_intent_id = ANY (v_pis))
     ORDER BY s.id FOR UPDATE) c;
  IF v_ids IS NULL THEN RETURN 0; END IF;
  UPDATE commerce.settlement_obligation SET swap_unlocked_at = pg_catalog.now() WHERE id = ANY (v_ids);
  GET DIAGNOSTICS v_cleared = ROW_COUNT;
  -- the ONE definition of "disputed" (domain: lineageDisputedIn): any other dispute of the lineage still locks it
  IF EXISTS (SELECT 1 FROM commerce."order" o WHERE o.id = ANY (v_orders) AND o.status = 'DISPUTED')
     OR EXISTS (SELECT 1 FROM commerce.settlement_obligation s
                 WHERE s.kind = 'DISPUTE' AND (s.order_id = ANY (v_orders) OR s.payment_intent_id = ANY (v_pis))
                   AND (s.dispute_status IS NULL
                        OR s.dispute_status IN ('needs_response', 'under_review', 'warning_needs_response', 'warning_under_review', 'lost')
                        OR (s.dispute_status = 'won' AND s.chargeback_activated_at IS NOT NULL AND s.swap_unlocked_at IS NULL))) THEN
    RAISE EXCEPTION 'DISPUTE_STILL_OPEN' USING ERRCODE = '55000'; END IF;
  RETURN v_cleared;
END $$;

ALTER TABLE ops.role_permission DROP CONSTRAINT chk_rp_lock_campaign_decision;
DELETE FROM ops.role_permission WHERE capability IN ('CAMPAIGN_READ', 'CAMPAIGN_PROPOSE', 'CAMPAIGN_WITHDRAW', 'CAMPAIGN_REJECT', 'CAMPAIGN_APPROVE', 'CAMPAIGN_CANCEL', 'CAMPAIGN_END');
DROP FUNCTION commerce.campaign_end(uuid, char, uuid), commerce.campaign_cancel(uuid, char, uuid), commerce.campaign_approve(uuid, char, uuid), commerce.campaign_reject(uuid, char, uuid),
  commerce.campaign_withdraw(uuid, uuid), commerce.campaign_propose(uuid, uuid, text, text, text, integer, timestamptz, timestamptz, integer, text), commerce.campaign_lock_row(uuid, boolean),
  commerce.campaign_assert_step_up(uuid, char, text, char), commerce.campaign_decision_locks(), commerce.campaign_admin_role(uuid, text), commerce.campaign_id_payload_sha(uuid),
  commerce.campaign_payload_sha(uuid, text, integer, timestamptz, timestamptz, integer);

CREATE OR REPLACE FUNCTION commerce.price_campaign_guard() RETURNS trigger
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
RESET ROLE;
