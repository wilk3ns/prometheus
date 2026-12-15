-- migrate:up
-- T7 M-0.1 (ENG-T7 M-0 item 1; COMM-ARCH-T7-RULINGS section 2 rows U-7 and U-6; architect T7 plan rulings 1-5). 0001-0024 are FROZEN. Additive; every re-bodied function keeps its signature and its ACL.
--   1  U-7 manual-refund ceilings: commerce.manual_refund_self_approve_ceiling(role) is the ONE statement of the role ceilings (OPS_MANAGER 15000, SUPER_ADMIN 50000, every other role 0);
--      commerce.refund_approve_core applies LEAST(admin cap, role ceiling) to a SELF-approval (action MANUAL_REFUND_REQUEST: the creator approves its own request in the creating transaction),
--      and refuses a queued approval (action REFUND_APPROVE) by the request's own creator (approver <> creator). A queued approval by ANOTHER admin keeps the 0021 rule (SUPER_ADMIN uncapped, others by
--      their personal cap), so a EUR 500-1000 request needs a second SUPER_ADMIN (or the operator CLI): the founder-visible consequence is UPSTREAM flag 1 of the T7 plan.
--      The self-approval ceiling is cumulative per order and creator (R1 HIGH): the creator's earlier self-approved OPS_MANUAL refunds of the order plus this one must stay <= LEAST(cap, ceiling); the rest queues.
--   2  U-7 order cap: a BEFORE INSERT guard keeps the CUMULATIVE staff-created (OPS_MANUAL) amount of one order <= min(paid card cents, 100000). The card-paid amount of an order is its gross_eur_cents.
--   3  U-7 closed reason set: the six codes, in api_self_approve_manual_refund and on the obligation leg of every OPS_MANUAL request.
--   4  U-6: a partner payout above 1500 cents exists only for an order of >= 2 ACTIVE items and >= 11500 list cents (CFO Guard 1 basis); the mint ceiling of 0005/0024 is unchanged.
SET LOCAL ROLE migrator;

-- 1. who created a staff refund: the approver <> creator rule needs a creator. Legacy rows keep NULL (a NULL creator is never equal to an approver). New OPS_MANUAL rows must carry one (NOT VALID: new writes only).
ALTER TABLE commerce.refund_approval_request ADD COLUMN created_by_admin_id uuid REFERENCES ops.admin_user(id);
ALTER TABLE commerce.refund_approval_request ADD CONSTRAINT chk_rar_ops_manual_creator
  CHECK (category <> 'OPS_MANUAL' OR created_by_admin_id IS NOT NULL) NOT VALID;
GRANT INSERT (created_by_admin_id) ON commerce.refund_approval_request TO app_core;

CREATE FUNCTION commerce.manual_refund_self_approve_ceiling(p_role text) RETURNS bigint
  LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE p_role WHEN 'OPS_MANAGER' THEN 15000::bigint WHEN 'SUPER_ADMIN' THEN 50000::bigint ELSE 0::bigint END $$;
REVOKE ALL ON FUNCTION commerce.manual_refund_self_approve_ceiling(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commerce.manual_refund_self_approve_ceiling(text) TO app_core, ops_api;

CREATE OR REPLACE FUNCTION commerce.refund_approve_core(p_request_id uuid, p_admin_user_id uuid, p_challenge_sha char(64), p_action text, p_payload_sha text)
  RETURNS TABLE (obligation_id uuid, newly_approved boolean)
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_req commerce.refund_approval_request%ROWTYPE; v_admin ops.admin_user%ROWTYPE; v_ceiling bigint; v_cap bigint; v_prior bigint;
BEGIN
  SELECT * INTO v_req FROM commerce.refund_approval_request r WHERE r.id = p_request_id FOR UPDATE;
  IF NOT FOUND OR v_req.status <> 'PENDING_APPROVAL'
     OR NOT (p_action = 'REFUND_APPROVE'
             OR (p_action = 'MANUAL_REFUND_REQUEST' AND v_req.category = 'OPS_MANUAL' AND v_req.created_at = pg_catalog.now())) THEN  -- L5
    RAISE EXCEPTION 'REFUND_APPROVE_CORE_STATE' USING ERRCODE = '42501'; END IF;
  SELECT * INTO v_admin FROM ops.admin_user u WHERE u.id = p_admin_user_id;
  IF NOT FOUND OR v_admin.status <> 'ACTIVE' OR NOT ops.role_may(v_admin.role, 'REFUND_APPROVE') THEN
    RAISE EXCEPTION 'REFUND_APPROVER_ROLE' USING ERRCODE = '42501'; END IF;
  IF p_action = 'MANUAL_REFUND_REQUEST' THEN
    -- U-7 self-approval: only the creator, only within LEAST(personal cap, role ceiling); a SUPER_ADMIN without a personal cap is bounded by its ceiling alone
    v_ceiling := commerce.manual_refund_self_approve_ceiling(v_admin.role);
    v_cap := LEAST(coalesce(v_admin.refund_cap_eur_cents, CASE WHEN v_admin.role = 'SUPER_ADMIN' THEN v_ceiling ELSE 0 END), v_ceiling);
    -- the ceiling is a TOTAL, not a per-request size: what this creator already self-approved on the same order counts. The DB serialises the approvals of one order ITSELF (the order row lock, held to commit; the app's L0->L2 order
    -- lock is the same lock, re-taking it in this transaction is a no-op), so a caller that skips the app lock still cannot make two concurrent self-approvals both see an empty total
    PERFORM 1 FROM commerce."order" o WHERE o.id = v_req.order_id FOR UPDATE; -- U-7 order lock
    SELECT coalesce(pg_catalog.sum(r.amount_eur_cents), 0)::bigint INTO v_prior
      FROM commerce.refund_approval_request r
     WHERE r.order_id = v_req.order_id AND r.category = 'OPS_MANUAL' AND r.status = 'APPROVED'
       AND r.created_by_admin_id = p_admin_user_id AND r.approved_by_admin_id = r.created_by_admin_id;
    IF v_req.created_by_admin_id IS DISTINCT FROM p_admin_user_id OR v_req.amount_eur_cents IS NULL OR v_prior + v_req.amount_eur_cents > v_cap
       OR EXISTS (SELECT 1 FROM commerce.settlement_obligation s
                   WHERE s.refund_approval_request_id = p_request_id AND s.kind = 'FULL_REFUND') THEN
      RAISE EXCEPTION 'REFUND_APPROVAL_CAP_EXCEEDED' USING ERRCODE = '42501'; END IF;
  ELSE
    IF v_req.category = 'OPS_MANUAL' AND v_req.created_by_admin_id = p_admin_user_id THEN
      RAISE EXCEPTION 'REFUND_APPROVER_IS_CREATOR' USING ERRCODE = '42501'; END IF;
    IF v_admin.role <> 'SUPER_ADMIN' AND (v_req.amount_eur_cents IS NULL
         OR v_req.amount_eur_cents > coalesce(v_admin.refund_cap_eur_cents, 0)
         OR EXISTS (SELECT 1 FROM commerce.settlement_obligation s
                     WHERE s.refund_approval_request_id = p_request_id AND s.kind = 'FULL_REFUND')) THEN
      RAISE EXCEPTION 'REFUND_APPROVAL_CAP_EXCEEDED' USING ERRCODE = '42501'; END IF;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM ops.admin_webauthn_challenge c
                  WHERE c.challenge_sha256 = p_challenge_sha AND c.admin_user_id = p_admin_user_id AND c.purpose = 'STEP_UP'
                    AND c.action_type = p_action AND c.payload_sha256 = p_payload_sha AND c.consumed_at = pg_catalog.now()) THEN
    RAISE EXCEPTION 'REFUND_APPROVAL_STEP_UP_MISSING' USING ERRCODE = '42501'; END IF;
  UPDATE commerce.refund_approval_request SET status = 'APPROVED', approved_at = pg_catalog.now(), approved_by_admin_id = p_admin_user_id,
         approver_role = v_admin.role, step_up_challenge_sha256 = p_challenge_sha WHERE id = p_request_id;
  RETURN QUERY WITH u AS (
    UPDATE commerce.settlement_obligation s SET status = 'PENDING', released_at = pg_catalog.now(), updated_at = pg_catalog.now()
     WHERE s.refund_approval_request_id = p_request_id AND s.status = 'AWAITING_APPROVAL' RETURNING s.id)
    SELECT u.id, true FROM u ORDER BY u.id;
END $$;

-- 3. the closed reason set (a code, never a sentence: it is hashed into the signed payload and stored on the leg)
CREATE OR REPLACE FUNCTION commerce.api_self_approve_manual_refund(p_request_id uuid, p_admin_user_id uuid, p_challenge_sha char(64), p_reason_code text)
  RETURNS TABLE (obligation_id uuid, newly_approved boolean)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_req commerce.refund_approval_request%ROWTYPE;
BEGIN
  IF p_reason_code IS NULL OR p_reason_code NOT IN ('GOODWILL_DELAY', 'DUPLICATE_CHARGE', 'TECH_FAILURE_VOICE_OR_VAULT', 'WIKI_ERROR_POST_PAY',
                                                    'OPS_ESCALATION_APPROVED', 'LEGAL_WITHDRAWAL') THEN
    RAISE EXCEPTION 'MANUAL_REFUND_REASON_INVALID' USING ERRCODE = '22023'; END IF;
  SELECT * INTO v_req FROM commerce.refund_approval_request r WHERE r.id = p_request_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'REFUND_REQUEST_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  IF v_req.category <> 'OPS_MANUAL' OR v_req.status <> 'PENDING_APPROVAL' OR v_req.created_at <> pg_catalog.now()
     OR v_req.created_by_admin_id IS DISTINCT FROM p_admin_user_id
     OR NOT EXISTS (SELECT 1 FROM commerce.settlement_obligation s WHERE s.refund_approval_request_id = v_req.id) THEN
    RAISE EXCEPTION 'MANUAL_REFUND_SELF_APPROVAL_INVALID' USING ERRCODE = '42501'; END IF;
  RETURN QUERY SELECT c.obligation_id, c.newly_approved FROM commerce.refund_approve_core(v_req.id, p_admin_user_id, p_challenge_sha,
    'MANUAL_REFUND_REQUEST',
    pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.format(
      '{"amount_eur_cents":%s,"order_id":%s,"reason_code":%s,"request_id":%s}',
      v_req.amount_eur_cents::text, pg_catalog.to_json(v_req.order_id::text)::text,
      pg_catalog.to_json(p_reason_code)::text, pg_catalog.to_json(v_req.id::text)::text), 'UTF8')), 'hex')) c;
END $$;

CREATE FUNCTION commerce.guard_manual_refund_leg_reason() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.refund_approval_request_id IS NOT NULL
     AND EXISTS (SELECT 1 FROM commerce.refund_approval_request r WHERE r.id = NEW.refund_approval_request_id AND r.category = 'OPS_MANUAL')
     AND NEW.reason_code NOT IN ('GOODWILL_DELAY', 'DUPLICATE_CHARGE', 'TECH_FAILURE_VOICE_OR_VAULT', 'WIKI_ERROR_POST_PAY',
                                 'OPS_ESCALATION_APPROVED', 'LEGAL_WITHDRAWAL') THEN
    RAISE EXCEPTION 'MANUAL_REFUND_REASON_INVALID: %', NEW.reason_code USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_so_manual_refund_reason BEFORE INSERT ON commerce.settlement_obligation
  FOR EACH ROW EXECUTE FUNCTION commerce.guard_manual_refund_leg_reason();

-- 2. the cumulative per-order ceiling of staff-created refunds: the trigger takes the order row lock itself (SECURITY DEFINER: the inserting login may read an order, not lock it), so two concurrent requests of one order are serialised
--    whatever the caller did, and the second one sees the first
CREATE FUNCTION commerce.guard_manual_refund_order_cap() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_gross bigint; v_prior bigint;
BEGIN
  IF NEW.category = 'OPS_MANUAL' THEN
    SELECT o.gross_eur_cents INTO v_gross FROM commerce."order" o WHERE o.id = NEW.order_id FOR UPDATE; -- U-7 order lock
    SELECT coalesce(pg_catalog.sum(r.amount_eur_cents), 0)::bigint INTO v_prior
      FROM commerce.refund_approval_request r WHERE r.order_id = NEW.order_id AND r.category = 'OPS_MANUAL';
    IF v_gross IS NULL OR NEW.amount_eur_cents IS NULL
       OR v_prior + NEW.amount_eur_cents > LEAST(v_gross, 100000::bigint) THEN
      RAISE EXCEPTION 'MANUAL_REFUND_ORDER_CAP_EXCEEDED' USING ERRCODE = '23514'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_rar_manual_refund_order_cap BEFORE INSERT ON commerce.refund_approval_request
  FOR EACH ROW EXECUTE FUNCTION commerce.guard_manual_refund_order_cap();

-- 4. U-6: a payout above the single-item tier needs the CFO Guard 1 order (>= 2 ACTIVE items and >= 11500 list cents); the TypeScript rule (partnerPayoutCents) clamps before the insert, this is the backstop
CREATE FUNCTION commerce.cac_payout_guard_tier() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_list bigint; v_items bigint;
BEGIN
  IF NEW.amount_eur_cents > 1500 THEN
    SELECT o.list_subtotal_eur_cents INTO v_list FROM commerce."order" o WHERE o.id = NEW.referee_order_id;
    SELECT pg_catalog.count(*) INTO v_items FROM commerce.order_item i WHERE i.order_id = NEW.referee_order_id AND i.item_status = 'ACTIVE';
    IF v_list IS NULL OR v_list < 11500 OR v_items < 2 THEN
      RAISE EXCEPTION 'CAC_PAYOUT_ABOVE_SINGLE_ITEM_TIER' USING ERRCODE = '23514'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_cac_payout_guard_tier BEFORE INSERT ON commerce.cac_payout
  FOR EACH ROW EXECUTE FUNCTION commerce.cac_payout_guard_tier();

-- 4b. U-6 (R1 MEDIUM): the backstop covers UPDATE too. The amount and the order never change after the insert, and a payout above the single-item tier moves to APPROVED only while Guard 1 still holds
--     (an item cancelled after the insert can drop the order below it); app_core keeps UPDATE on the status column alone (the only column the vest logic writes).
CREATE FUNCTION commerce.cac_payout_guard_update() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_list bigint; v_items bigint;
BEGIN
  IF NEW.amount_eur_cents IS DISTINCT FROM OLD.amount_eur_cents OR NEW.referee_order_id IS DISTINCT FROM OLD.referee_order_id THEN
    RAISE EXCEPTION 'CAC_PAYOUT_IMMUTABLE_COLUMN' USING ERRCODE = '23514'; END IF;
  IF NEW.status = 'APPROVED' AND OLD.status IS DISTINCT FROM 'APPROVED' AND NEW.amount_eur_cents > 1500 THEN
    SELECT o.list_subtotal_eur_cents INTO v_list FROM commerce."order" o WHERE o.id = NEW.referee_order_id;
    SELECT pg_catalog.count(*) INTO v_items FROM commerce.order_item i WHERE i.order_id = NEW.referee_order_id AND i.item_status = 'ACTIVE';
    IF v_list IS NULL OR v_list < 11500 OR v_items < 2 THEN
      RAISE EXCEPTION 'CAC_PAYOUT_ABOVE_SINGLE_ITEM_TIER' USING ERRCODE = '23514'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_cac_payout_guard_update BEFORE UPDATE ON commerce.cac_payout
  FOR EACH ROW EXECUTE FUNCTION commerce.cac_payout_guard_update();
REVOKE UPDATE ON commerce.cac_payout FROM app_core;
GRANT UPDATE (status) ON commerce.cac_payout TO app_core;

RESET ROLE;

-- migrate:down
SET LOCAL ROLE migrator;
-- refused while any staff refund carries a creator (the column and the approver <> creator evidence would be dropped); scripts/db-rollback-preflights.mjs refuses the same state first
DO $guard$
BEGIN
  IF EXISTS (SELECT 1 FROM commerce.refund_approval_request WHERE created_by_admin_id IS NOT NULL) THEN
    RAISE EXCEPTION '0025_DOWN_BLOCKED_REFUND_CREATOR_EVIDENCE: staff refund requests carry their creator' USING ERRCODE = '55000'; END IF;
END $guard$;
REVOKE UPDATE (status) ON commerce.cac_payout FROM app_core;
GRANT UPDATE ON commerce.cac_payout TO app_core;
DROP TRIGGER trg_cac_payout_guard_update ON commerce.cac_payout;
DROP FUNCTION commerce.cac_payout_guard_update();
DROP TRIGGER trg_cac_payout_guard_tier ON commerce.cac_payout;
DROP FUNCTION commerce.cac_payout_guard_tier();
DROP TRIGGER trg_rar_manual_refund_order_cap ON commerce.refund_approval_request;
DROP FUNCTION commerce.guard_manual_refund_order_cap();
DROP TRIGGER trg_so_manual_refund_reason ON commerce.settlement_obligation;
DROP FUNCTION commerce.guard_manual_refund_leg_reason();
CREATE OR REPLACE FUNCTION commerce.api_self_approve_manual_refund(p_request_id uuid, p_admin_user_id uuid, p_challenge_sha char(64), p_reason_code text)
  RETURNS TABLE (obligation_id uuid, newly_approved boolean)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_req commerce.refund_approval_request%ROWTYPE;
BEGIN
  IF p_reason_code IS NULL OR p_reason_code !~ '^[A-Z][A-Z0-9_]{2,63}$' THEN
    RAISE EXCEPTION 'MANUAL_REFUND_REASON_INVALID' USING ERRCODE = '22023'; END IF;
  SELECT * INTO v_req FROM commerce.refund_approval_request r WHERE r.id = p_request_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'REFUND_REQUEST_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  IF v_req.category <> 'OPS_MANUAL' OR v_req.status <> 'PENDING_APPROVAL' OR v_req.created_at <> pg_catalog.now()
     OR NOT EXISTS (SELECT 1 FROM commerce.settlement_obligation s WHERE s.refund_approval_request_id = v_req.id) THEN
    RAISE EXCEPTION 'MANUAL_REFUND_SELF_APPROVAL_INVALID' USING ERRCODE = '42501'; END IF;
  RETURN QUERY SELECT c.obligation_id, c.newly_approved FROM commerce.refund_approve_core(v_req.id, p_admin_user_id, p_challenge_sha,
    'MANUAL_REFUND_REQUEST',
    pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.format(
      '{"amount_eur_cents":%s,"order_id":%s,"reason_code":%s,"request_id":%s}',
      v_req.amount_eur_cents::text, pg_catalog.to_json(v_req.order_id::text)::text,
      pg_catalog.to_json(p_reason_code)::text, pg_catalog.to_json(v_req.id::text)::text), 'UTF8')), 'hex')) c;
END $$;
CREATE OR REPLACE FUNCTION commerce.refund_approve_core(p_request_id uuid, p_admin_user_id uuid, p_challenge_sha char(64), p_action text, p_payload_sha text)
  RETURNS TABLE (obligation_id uuid, newly_approved boolean)
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_req commerce.refund_approval_request%ROWTYPE; v_admin ops.admin_user%ROWTYPE;
BEGIN
  SELECT * INTO v_req FROM commerce.refund_approval_request r WHERE r.id = p_request_id FOR UPDATE;
  IF NOT FOUND OR v_req.status <> 'PENDING_APPROVAL'
     OR NOT (p_action = 'REFUND_APPROVE'
             OR (p_action = 'MANUAL_REFUND_REQUEST' AND v_req.category = 'OPS_MANUAL' AND v_req.created_at = pg_catalog.now())) THEN  -- L5
    RAISE EXCEPTION 'REFUND_APPROVE_CORE_STATE' USING ERRCODE = '42501'; END IF;
  SELECT * INTO v_admin FROM ops.admin_user u WHERE u.id = p_admin_user_id;
  IF NOT FOUND OR v_admin.status <> 'ACTIVE' OR NOT ops.role_may(v_admin.role, 'REFUND_APPROVE') THEN
    RAISE EXCEPTION 'REFUND_APPROVER_ROLE' USING ERRCODE = '42501'; END IF;
  IF v_admin.role <> 'SUPER_ADMIN' AND (v_req.amount_eur_cents IS NULL
       OR v_req.amount_eur_cents > coalesce(v_admin.refund_cap_eur_cents, 0)
       OR EXISTS (SELECT 1 FROM commerce.settlement_obligation s
                   WHERE s.refund_approval_request_id = p_request_id AND s.kind = 'FULL_REFUND')) THEN
    RAISE EXCEPTION 'REFUND_APPROVAL_CAP_EXCEEDED' USING ERRCODE = '42501'; END IF;
  IF NOT EXISTS (SELECT 1 FROM ops.admin_webauthn_challenge c
                  WHERE c.challenge_sha256 = p_challenge_sha AND c.admin_user_id = p_admin_user_id AND c.purpose = 'STEP_UP'
                    AND c.action_type = p_action AND c.payload_sha256 = p_payload_sha AND c.consumed_at = pg_catalog.now()) THEN
    RAISE EXCEPTION 'REFUND_APPROVAL_STEP_UP_MISSING' USING ERRCODE = '42501'; END IF;
  UPDATE commerce.refund_approval_request SET status = 'APPROVED', approved_at = pg_catalog.now(), approved_by_admin_id = p_admin_user_id,
         approver_role = v_admin.role, step_up_challenge_sha256 = p_challenge_sha WHERE id = p_request_id;
  RETURN QUERY WITH u AS (
    UPDATE commerce.settlement_obligation s SET status = 'PENDING', released_at = pg_catalog.now(), updated_at = pg_catalog.now()
     WHERE s.refund_approval_request_id = p_request_id AND s.status = 'AWAITING_APPROVAL' RETURNING s.id)
    SELECT u.id, true FROM u ORDER BY u.id;
END $$;
DROP FUNCTION commerce.manual_refund_self_approve_ceiling(text);
ALTER TABLE commerce.refund_approval_request DROP CONSTRAINT chk_rar_ops_manual_creator;
ALTER TABLE commerce.refund_approval_request DROP COLUMN created_by_admin_id;
RESET ROLE;
