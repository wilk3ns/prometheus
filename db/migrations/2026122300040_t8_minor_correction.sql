-- migrate:up
-- T8 P13 (ENG-T8 M-10, S-3, D-5; ARCHITECT-R4 Q3; ARCHITECT-P12-BE2-EXIT section 2). 0001-0039 are FROZEN; this only adds.
--   1  identity: an ops correction that makes an adult a minor clears the acknowledgement of the minor notice, asks for a new one (`minor_reack_required_at`) and withdraws every marketing consent.
--      The student answers through identity.ack_minor_notice, the only way app_core can write those columns of a completed profile.
--   2  commerce: the close reason MINOR_REATTEST, the ops-api may enqueue exactly that close, and it may revoke the parent pay links of the orders the correction closes.
--   3  apps: the frozen snapshot of the student's unsubmitted applications follows the correction, and the ops-api may add the checklist items a minor needs.
--   4  commerce: "retry now" of a failing obligation, audited. It writes the audit row and nothing else.
-- N-1: the added column is NULL and unread by the old code; every CHECK is widened, never narrowed; the replaced functions keep their signatures. The old core stores an unknown close reason as OPS and
-- never writes the new values. An old ops-api that corrects a student into a minor sets the re-acknowledgement without closing the orders: the new core still refuses their payment.
SET LOCAL ROLE migrator;

-- 1. ------------------------------------------------------------------------------------------------------------------------------
ALTER TABLE identity.applicant
  ADD COLUMN minor_reack_required_at timestamptz,
  DROP CONSTRAINT chk_completed_minor_ack,
  ADD CONSTRAINT chk_completed_minor_ack CHECK (
    profile_completed_at IS NULL
    OR dob <= ((profile_completed_at AT TIME ZONE 'UTC')::date - INTERVAL '18 years')
    OR minor_notice_ack_at IS NOT NULL
    OR minor_reack_required_at IS NOT NULL),
  -- a pending request and an acknowledgement never stand side by side: whoever reads one of them reads the whole state
  ADD CONSTRAINT chk_minor_reack_pending CHECK (minor_reack_required_at IS NULL OR minor_notice_ack_at IS NULL);
GRANT SELECT (minor_reack_required_at) ON identity.applicant TO ops_api;

ALTER TABLE identity.privileged_op_guard
  DROP CONSTRAINT privileged_op_guard_op_check,
  ADD CONSTRAINT privileged_op_guard_op_check CHECK (op IN ('DELETE_ACCOUNT', 'OPS_CORRECTION', 'MINOR_REACK'));

CREATE OR REPLACE FUNCTION identity.applicant_completion_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'identity', 'pg_temp'
    AS $$
DECLARE v_correction boolean;
BEGIN
  IF OLD.identity_anchor_hmac <> NEW.identity_anchor_hmac THEN
    RAISE EXCEPTION 'IDENTITY_ANCHOR_IMMUTABLE' USING ERRCODE = '23514';
  END IF;
  v_correction := EXISTS (SELECT 1 FROM identity.privileged_op_guard WHERE op = 'OPS_CORRECTION' AND target_id = NEW.id);
  IF NEW.minor_reack_required_at IS DISTINCT FROM OLD.minor_reack_required_at
     AND NOT v_correction
     AND NOT EXISTS (SELECT 1 FROM identity.privileged_op_guard WHERE op = 'MINOR_REACK' AND target_id = NEW.id) THEN
    RAISE EXCEPTION 'MINOR_REACK_IMMUTABLE' USING ERRCODE = '23514';
  END IF;
  IF OLD.profile_completed_at IS NOT NULL AND NOT v_correction THEN
    IF NEW.dob IS DISTINCT FROM OLD.dob
       OR NEW.citizenship_country IS DISTINCT FROM OLD.citizenship_country
       OR NEW.residence_country IS DISTINCT FROM OLD.residence_country
       OR NEW.profile_completed_at IS DISTINCT FROM OLD.profile_completed_at
       OR ((NEW.minor_notice_ack_at IS DISTINCT FROM OLD.minor_notice_ack_at
            OR NEW.minor_notice_copy_sha256 IS DISTINCT FROM OLD.minor_notice_copy_sha256)
           AND NOT EXISTS (SELECT 1 FROM identity.privileged_op_guard WHERE op = 'MINOR_REACK' AND target_id = NEW.id)) THEN
      RAISE EXCEPTION 'COMPLETED_PROFILE_FIELDS_IMMUTABLE' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;

-- The correction of a completed profile. Age is counted at now(), on the UTC date, like the domain does. Three outcomes for the notice:
--   adult now                                  -> nothing is pending; the acknowledgement is what the operator passed
--   minor now, was an adult or already pending -> pending: the operator cannot acknowledge for the student, so what they passed is ignored
--   minor now, was a minor with a notice       -> the acknowledgement is what the operator passed
CREATE OR REPLACE FUNCTION identity.ops_correct_applicant_profile(p_applicant_id uuid, p_dob date, p_citizenship character, p_residence character, p_minor_ack_at timestamp with time zone, p_minor_copy_sha256 character) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'identity', 'pg_temp'
    AS $$
DECLARE
  v_old     record;
  v_adult   date := ((now() AT TIME ZONE 'UTC')::date - INTERVAL '18 years')::date;   -- born on or before: 18 today
  v_crosses boolean;
  v_reack   timestamptz;
BEGIN
  SELECT a.dob, a.minor_reack_required_at, a.profile_completed_at INTO v_old FROM identity.applicant a WHERE a.id = p_applicant_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  v_crosses := v_old.profile_completed_at IS NOT NULL AND v_old.dob <= v_adult AND p_dob > v_adult;
  v_reack := CASE WHEN p_dob <= v_adult THEN NULL WHEN v_crosses THEN now() ELSE v_old.minor_reack_required_at END;
  INSERT INTO identity.privileged_op_guard (op, target_id) VALUES ('OPS_CORRECTION', p_applicant_id);
  UPDATE identity.applicant
     SET dob = p_dob,
         citizenship_country = p_citizenship,
         residence_country = p_residence,
         minor_notice_ack_at = CASE WHEN v_reack IS NULL THEN p_minor_ack_at END,
         minor_notice_copy_sha256 = CASE WHEN v_reack IS NULL THEN p_minor_copy_sha256 END,
         minor_reack_required_at = v_reack,
         profile_version = profile_version + 1
   WHERE id = p_applicant_id;
  DELETE FROM identity.privileged_op_guard WHERE op = 'OPS_CORRECTION' AND target_id = p_applicant_id;
  IF v_crosses THEN
    -- D-5: no marketing to a minor who has not been asked. The withdrawal names the statement it withdraws (key, hash, locale of the latest row), as the identity module's own withdrawals do.
    INSERT INTO identity.consent_record (id, applicant_id, consent_kind, granted, copy_key, copy_sha256, locale)
    SELECT gen_random_uuid(), l.applicant_id, l.consent_kind, false, l.copy_key, l.copy_sha256, l.locale
      FROM (SELECT DISTINCT ON (c.consent_kind) c.*
              FROM identity.consent_record c
             WHERE c.applicant_id = p_applicant_id AND c.consent_kind IN ('MARKETING_EMAIL', 'MARKETING_TELEGRAM', 'MARKETING_WHATSAPP')
             ORDER BY c.consent_kind, c.created_at DESC, c.id DESC) l
     WHERE l.granted;
  END IF;
END $$;

-- The student's own acknowledgement of the notice a correction made necessary: false when nothing is pending (a repeat, or never asked). The caller writes the consent row in the same transaction.
CREATE FUNCTION identity.ack_minor_notice(p_applicant_id uuid, p_copy_sha256 character) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE v_done boolean;
BEGIN
  IF p_copy_sha256 IS NULL OR p_copy_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'MINOR_NOTICE_COPY_INVALID' USING ERRCODE = '22023'; END IF;
  PERFORM 1 FROM identity.applicant a WHERE a.id = p_applicant_id AND a.minor_reack_required_at IS NOT NULL FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO identity.privileged_op_guard (op, target_id) VALUES ('MINOR_REACK', p_applicant_id);
  UPDATE identity.applicant
     SET minor_notice_ack_at = now(), minor_notice_copy_sha256 = p_copy_sha256, minor_reack_required_at = NULL
   WHERE id = p_applicant_id AND minor_reack_required_at IS NOT NULL;
  v_done := FOUND;
  DELETE FROM identity.privileged_op_guard WHERE op = 'MINOR_REACK' AND target_id = p_applicant_id;
  RETURN v_done;
END $$;
REVOKE ALL ON FUNCTION identity.ack_minor_notice(uuid, character) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION identity.ack_minor_notice(uuid, character) TO app_core;

-- 2. ------------------------------------------------------------------------------------------------------------------------------
ALTER TABLE commerce."order"
  DROP CONSTRAINT order_close_reason_check,
  ADD CONSTRAINT order_close_reason_check CHECK (close_reason IN ('WINDOW_EXPIRED', 'LINK_EXPIRED', 'CART_EDIT', 'PI_CANCELED', 'OPS', 'ATTEMPTS_EXHAUSTED', 'MINOR_REATTEST'));

CREATE OR REPLACE FUNCTION commerce.guard_so_ops_insert() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF pg_catalog.pg_has_role(session_user, 'ops_api', 'MEMBER')
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = session_user AND r.rolsuper) THEN   -- a superuser login is the operator's, not the ops-api's
    IF NOT (NEW.kind = 'PARTIAL_REFUND'
            OR (NEW.kind = 'CLOSE_ORDER' AND NEW.reason_code = 'MINOR_REATTEST')
            OR (NEW.kind = 'SEND_RECEIPT' AND NEW.reason_code IN ('FAILED_REFUND', 'MANUAL_PAYOUT'))) THEN
      RAISE EXCEPTION 'OBLIGATION_KIND_FORBIDDEN' USING ERRCODE = '42501'; END IF;
  END IF;
  RETURN NEW;
END $$;

-- The parent pay links of the orders a correction closes stop working at once; the orders themselves are closed by their CLOSE_ORDER obligation (this never touches their status). The step-up is the
-- correction's own and its payload names no order, so the call is bound to what the correction DID: every order belongs to one student whose re-acknowledgement was requested by this very transaction.
CREATE FUNCTION commerce.api_revoke_links_of_orders(p_admin_id uuid, p_challenge_sha character, p_orders uuid[]) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE v_ok integer; v_revoked integer;
BEGIN
  PERFORM commerce.assert_l0_held();
  PERFORM ops.assert_step_up_in_tx(p_admin_id, p_challenge_sha, 'PROFILE_CORRECTION');
  SELECT count(*) INTO v_ok
    FROM commerce."order" o JOIN identity.applicant a ON a.id = o.applicant_id
   WHERE o.id = ANY (p_orders) AND o.status IN ('PENDING_PAYMENT', 'PENDING_PARENT') AND NOT o.requires_guardian
     AND a.minor_reack_required_at = now();
  IF p_orders IS NULL OR v_ok <> (SELECT count(DISTINCT x) FROM unnest(p_orders) x) OR array_position(p_orders, NULL) IS NOT NULL
     OR (SELECT count(DISTINCT o.applicant_id) FROM commerce."order" o WHERE o.id = ANY (p_orders)) > 1 THEN
    RAISE EXCEPTION 'LINK_REVOKE_NOT_OF_THIS_CORRECTION' USING ERRCODE = '42501'; END IF;
  UPDATE commerce.parent_pay_link SET status = 'REVOKED' WHERE order_id = ANY (p_orders) AND status = 'ACTIVE';
  GET DIAGNOSTICS v_revoked = ROW_COUNT;
  RETURN v_revoked;
END $$;
REVOKE ALL ON FUNCTION commerce.api_revoke_links_of_orders(uuid, character, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commerce.api_revoke_links_of_orders(uuid, character, uuid[]) TO ops_api;

-- 3. ------------------------------------------------------------------------------------------------------------------------------
-- The snapshot an application was matched on says whether the student is a minor; every later reader of the checklist asks it. Unsubmitted applications only; answers their ids.
CREATE FUNCTION apps.api_mark_snapshots_minor(p_admin_id uuid, p_challenge_sha character, p_applicant_id uuid) RETURNS SETOF uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  PERFORM ops.assert_step_up_in_tx(p_admin_id, p_challenge_sha, 'PROFILE_CORRECTION');
  IF NOT EXISTS (SELECT 1 FROM identity.applicant a WHERE a.id = p_applicant_id AND a.minor_reack_required_at = now()) THEN
    RAISE EXCEPTION 'SNAPSHOT_NOT_OF_THIS_CORRECTION' USING ERRCODE = '42501'; END IF;
  PERFORM 1 FROM apps.application a
    WHERE a.applicant_id = p_applicant_id AND a.status IN ('PAID_RESOLVING_REQ', 'OPS_REVIEW_REQ', 'COLLECTING_DOCS', 'READY_TO_SUBMIT')
    ORDER BY a.id FOR UPDATE;
  RETURN QUERY
    UPDATE apps.application a
       SET matched_profile_snapshot_json = pg_catalog.jsonb_set(a.matched_profile_snapshot_json, '{is_minor}', 'true'::jsonb), updated_at = now()
     WHERE a.applicant_id = p_applicant_id AND a.status IN ('PAID_RESOLVING_REQ', 'OPS_REVIEW_REQ', 'COLLECTING_DOCS', 'READY_TO_SUBMIT')
       AND a.matched_profile_snapshot_json IS NOT NULL
    RETURNING a.id;
END $$;
REVOKE ALL ON FUNCTION apps.api_mark_snapshots_minor(uuid, character, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION apps.api_mark_snapshots_minor(uuid, character, uuid) TO ops_api;

-- The slot group of one requirement of that student: created or locked, and its folded constraints stored when given. The ops-api login itself may lock a slot group and nothing more (ruling P2-2), so the
-- two writes the correction needs go through here, for the student this very transaction corrected.
CREATE FUNCTION apps.api_minor_slot_group(p_admin_id uuid, p_challenge_sha character, p_applicant_id uuid, p_id uuid, p_requirement_code text, p_strictest jsonb)
    RETURNS TABLE(id uuid, strictest_constraints_json jsonb)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  PERFORM ops.assert_step_up_in_tx(p_admin_id, p_challenge_sha, 'PROFILE_CORRECTION');
  IF NOT EXISTS (SELECT 1 FROM identity.applicant a WHERE a.id = p_applicant_id AND a.minor_reack_required_at = now()) THEN
    RAISE EXCEPTION 'SLOT_GROUP_NOT_OF_THIS_CORRECTION' USING ERRCODE = '42501'; END IF;
  IF p_strictest IS NOT NULL AND jsonb_typeof(p_strictest) <> 'object' THEN
    RAISE EXCEPTION 'SLOT_GROUP_CONSTRAINTS_INVALID' USING ERRCODE = '22023'; END IF;
  RETURN QUERY
    INSERT INTO apps.slot_group AS g (id, applicant_id, requirement_code, strictest_constraints_json)
    VALUES (p_id, p_applicant_id, p_requirement_code, coalesce(p_strictest, '{}'::jsonb))
    ON CONFLICT ON CONSTRAINT slot_group_applicant_id_requirement_code_key DO UPDATE SET updated_at = now(), strictest_constraints_json = coalesce(p_strictest, g.strictest_constraints_json)
    RETURNING g.id, g.strictest_constraints_json;
END $$;
REVOKE ALL ON FUNCTION apps.api_minor_slot_group(uuid, character, uuid, uuid, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION apps.api_minor_slot_group(uuid, character, uuid, uuid, text, jsonb) TO ops_api;
GRANT INSERT (id, application_id, slot_group_id, requirement_code, is_mandatory, phase, constraints_json, due_at), UPDATE (is_mandatory) ON apps.checklist_item TO ops_api;

-- 4. ------------------------------------------------------------------------------------------------------------------------------
ALTER TABLE commerce.settlement_resolution_audit
  DROP CONSTRAINT settlement_resolution_audit_action_check,
  ADD CONSTRAINT settlement_resolution_audit_action_check CHECK (action IN ('CLAIM', 'ABORT_CLAIM', 'SETTLE', 'RETRY_NOW')),
  DROP CONSTRAINT settlement_resolution_audit_check,
  ADD CONSTRAINT settlement_resolution_audit_check CHECK (
    (action IN ('CLAIM', 'ABORT_CLAIM') AND resolution IS NULL)
    OR (action = 'RETRY_NOW' AND resolution IS NULL AND external_ref IS NULL AND ticket_ref IS NOT NULL)
    OR (action = 'SETTLE' AND resolution IN ('PAID_MANUALLY', 'SETTLED_VIA_CHARGEBACK', 'DISPUTE_WON_REFUND_ISSUED', 'UNKNOWN_ORDER_REFUNDED', 'UNKNOWN_ORDER_RETAINED'))),
  DROP CONSTRAINT chk_settlement_res_audit_external_ref,
  ADD CONSTRAINT chk_settlement_res_audit_external_ref CHECK (
    (action IN ('CLAIM', 'ABORT_CLAIM', 'RETRY_NOW') AND external_ref IS NULL)
    OR (action = 'SETTLE'
        AND external_ref ~ '^(wise:[0-9]{6,32}|lhv:[A-Za-z0-9_-]{6,64}|re_[A-Za-z0-9]{8,64}|dp_[A-Za-z0-9]{8,64}|pi_[A-Za-z0-9]{8,64})$'
        AND regexp_replace(regexp_replace(external_ref, '^(wise:|lhv:|re_|dp_|pi_)', ''), '[^A-Za-z0-9]', '', 'g') !~* '^[a-z]{2}[0-9]{2}[a-z0-9]{11,30}$')),
  DROP CONSTRAINT settlement_resolution_audit_note_code_check,
  ADD CONSTRAINT settlement_resolution_audit_note_code_check CHECK (note_code IN ('CLAIM_FOR_WIRE_EXECUTION', 'CLAIM_RELEASED_BY_OPERATOR',
    'BANK_TRANSFER_CONFIRMED_BY_FINANCE', 'STRIPE_REFUND_CONFIRMED_ON_DASHBOARD', 'CHARGEBACK_LOSS_ACCEPTED', 'DUPLICATE_OR_TEST_UNKNOWN_ORDER', 'RETRY_AFTER_CAUSE_FIXED')),
  -- a retry and its note code belong together, in both directions
  ADD CONSTRAINT chk_settlement_res_audit_retry_note CHECK ((action = 'RETRY_NOW') = (note_code = 'RETRY_AFTER_CAUSE_FIXED'));

-- An operator says "the cause is fixed, try again now". The row is only checked and audited: the caller pulls the timer forward in the same transaction and the settlement driver does the rest, with its
-- failure count and therefore its next backoff unchanged. The signed payload is the SETTLEMENT_RESOLVE payload, recomputed here (canonical JSON, keys in code-point order).
CREATE FUNCTION commerce.api_retry_obligation_now(p_admin_id uuid, p_challenge_sha character, p_obligation_id uuid, p_ticket_ref text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE v_o commerce.settlement_obligation%ROWTYPE; v_payload text;
BEGIN
  PERFORM ops.assert_step_up_in_tx(p_admin_id, p_challenge_sha, 'SETTLEMENT_RESOLVE');
  IF p_obligation_id IS NULL OR p_ticket_ref IS NULL OR p_ticket_ref !~ '^OPS-[0-9]{1,8}$' THEN
    RAISE EXCEPTION 'RESOLUTION_ARGS_INVALID' USING ERRCODE = '22023'; END IF;
  v_payload := format(
    '{"action":"RETRY_NOW","external_ref":null,"note_code":"RETRY_AFTER_CAUSE_FIXED","obligation_id":%s,"payee_verified_same_as_payer":false,"resolution":null,"ticket_ref":%s}',
    to_json(p_obligation_id::text)::text, to_json(p_ticket_ref)::text);
  IF NOT EXISTS (SELECT 1 FROM ops.admin_webauthn_challenge c
                  WHERE c.challenge_sha256 = p_challenge_sha AND c.payload_sha256 = encode(sha256(convert_to(v_payload, 'UTF8')), 'hex')) THEN
    RAISE EXCEPTION 'RETRY_NOW_PAYLOAD_MISMATCH' USING ERRCODE = '42501'; END IF;
  SELECT * INTO v_o FROM commerce.settlement_obligation s WHERE s.id = p_obligation_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'OBLIGATION_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  IF v_o.status NOT IN ('PENDING', 'VENDOR_PENDING') THEN RAISE EXCEPTION 'NOT_OPEN' USING ERRCODE = '55000'; END IF;
  IF v_o.ops_resolution IS NOT NULL THEN RAISE EXCEPTION 'ALREADY_CLAIMED' USING ERRCODE = '55000'; END IF;
  IF v_o.consecutive_failures = 0 THEN RAISE EXCEPTION 'NOT_IN_BACKOFF' USING ERRCODE = '55000'; END IF;
  INSERT INTO commerce.settlement_resolution_audit (obligation_id, action, operator_id, note_code, ticket_ref)
  VALUES (p_obligation_id, 'RETRY_NOW', p_admin_id::text, 'RETRY_AFTER_CAUSE_FIXED', p_ticket_ref);
END $_$;
REVOKE ALL ON FUNCTION commerce.api_retry_obligation_now(uuid, character, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commerce.api_retry_obligation_now(uuid, character, uuid, text) TO ops_api;

RESET ROLE;

-- migrate:down
SET LOCAL ROLE migrator;
DO $pre$
BEGIN
  IF EXISTS (SELECT 1 FROM identity.applicant WHERE minor_reack_required_at IS NOT NULL) THEN
    RAISE EXCEPTION 'DOWN_0040_PENDING_REACK: a student still owes the minor notice an answer; the older schema has no state for it' USING ERRCODE = '55000'; END IF;
  IF EXISTS (SELECT 1 FROM commerce."order" WHERE close_reason = 'MINOR_REATTEST')
     OR EXISTS (SELECT 1 FROM commerce.settlement_obligation WHERE reason_code = 'MINOR_REATTEST') THEN
    RAISE EXCEPTION 'DOWN_0040_MINOR_REATTEST: orders were closed or refused after a correction; the older schema cannot say so' USING ERRCODE = '55000'; END IF;
  IF EXISTS (SELECT 1 FROM commerce.settlement_resolution_audit WHERE action = 'RETRY_NOW') THEN
    RAISE EXCEPTION 'DOWN_0040_RETRY_AUDIT: the audit trail holds retries and is append-only' USING ERRCODE = '55000'; END IF;
END $pre$;

DROP FUNCTION commerce.api_retry_obligation_now(uuid, character, uuid, text);
ALTER TABLE commerce.settlement_resolution_audit
  DROP CONSTRAINT chk_settlement_res_audit_retry_note,
  DROP CONSTRAINT settlement_resolution_audit_note_code_check,
  ADD CONSTRAINT settlement_resolution_audit_note_code_check CHECK ((note_code = ANY (ARRAY['CLAIM_FOR_WIRE_EXECUTION'::text, 'CLAIM_RELEASED_BY_OPERATOR'::text, 'BANK_TRANSFER_CONFIRMED_BY_FINANCE'::text, 'STRIPE_REFUND_CONFIRMED_ON_DASHBOARD'::text, 'CHARGEBACK_LOSS_ACCEPTED'::text, 'DUPLICATE_OR_TEST_UNKNOWN_ORDER'::text]))),
  DROP CONSTRAINT chk_settlement_res_audit_external_ref,
  ADD CONSTRAINT chk_settlement_res_audit_external_ref CHECK ((((action = ANY (ARRAY['CLAIM'::text, 'ABORT_CLAIM'::text])) AND (external_ref IS NULL)) OR ((action = 'SETTLE'::text) AND (external_ref ~ '^(wise:[0-9]{6,32}|lhv:[A-Za-z0-9_-]{6,64}|re_[A-Za-z0-9]{8,64}|dp_[A-Za-z0-9]{8,64}|pi_[A-Za-z0-9]{8,64})$'::text) AND (regexp_replace(regexp_replace(external_ref, '^(wise:|lhv:|re_|dp_|pi_)'::text, ''::text), '[^A-Za-z0-9]'::text, ''::text, 'g'::text) !~* '^[a-z]{2}[0-9]{2}[a-z0-9]{11,30}$'::text)))),
  DROP CONSTRAINT settlement_resolution_audit_check,
  ADD CONSTRAINT settlement_resolution_audit_check CHECK ((((action = ANY (ARRAY['CLAIM'::text, 'ABORT_CLAIM'::text])) AND (resolution IS NULL)) OR ((action = 'SETTLE'::text) AND (resolution = ANY (ARRAY['PAID_MANUALLY'::text, 'SETTLED_VIA_CHARGEBACK'::text, 'DISPUTE_WON_REFUND_ISSUED'::text, 'UNKNOWN_ORDER_REFUNDED'::text, 'UNKNOWN_ORDER_RETAINED'::text]))))),
  DROP CONSTRAINT settlement_resolution_audit_action_check,
  ADD CONSTRAINT settlement_resolution_audit_action_check CHECK ((action = ANY (ARRAY['CLAIM'::text, 'ABORT_CLAIM'::text, 'SETTLE'::text])));

REVOKE INSERT (id, application_id, slot_group_id, requirement_code, is_mandatory, phase, constraints_json, due_at), UPDATE (is_mandatory) ON apps.checklist_item FROM ops_api;
DROP FUNCTION apps.api_minor_slot_group(uuid, character, uuid, uuid, text, jsonb);
DROP FUNCTION apps.api_mark_snapshots_minor(uuid, character, uuid);

DROP FUNCTION commerce.api_revoke_links_of_orders(uuid, character, uuid[]);
CREATE OR REPLACE FUNCTION commerce.guard_so_ops_insert() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF pg_catalog.pg_has_role(session_user, 'ops_api', 'MEMBER')
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = session_user AND r.rolsuper) THEN   -- a superuser login is the operator's, not the ops-api's
    IF NOT (NEW.kind = 'PARTIAL_REFUND'
            OR (NEW.kind = 'SEND_RECEIPT' AND NEW.reason_code IN ('FAILED_REFUND', 'MANUAL_PAYOUT'))) THEN
      RAISE EXCEPTION 'OBLIGATION_KIND_FORBIDDEN' USING ERRCODE = '42501'; END IF;
  END IF;
  RETURN NEW;
END $$;
ALTER TABLE commerce."order"
  DROP CONSTRAINT order_close_reason_check,
  ADD CONSTRAINT order_close_reason_check CHECK ((close_reason = ANY (ARRAY['WINDOW_EXPIRED'::text, 'LINK_EXPIRED'::text, 'CART_EDIT'::text, 'PI_CANCELED'::text, 'OPS'::text, 'ATTEMPTS_EXHAUSTED'::text])));

DROP FUNCTION identity.ack_minor_notice(uuid, character);
CREATE OR REPLACE FUNCTION identity.ops_correct_applicant_profile(p_applicant_id uuid, p_dob date, p_citizenship character, p_residence character, p_minor_ack_at timestamp with time zone, p_minor_copy_sha256 character) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'identity', 'pg_temp'
    AS $$
BEGIN
  INSERT INTO identity.privileged_op_guard (op, target_id) VALUES ('OPS_CORRECTION', p_applicant_id);
  UPDATE identity.applicant
     SET dob = p_dob,
         citizenship_country = p_citizenship,
         residence_country = p_residence,
         minor_notice_ack_at = p_minor_ack_at,
         minor_notice_copy_sha256 = p_minor_copy_sha256,
         profile_version = profile_version + 1
   WHERE id = p_applicant_id;
  DELETE FROM identity.privileged_op_guard WHERE op = 'OPS_CORRECTION' AND target_id = p_applicant_id;
END $$;
CREATE OR REPLACE FUNCTION identity.applicant_completion_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'identity', 'pg_temp'
    AS $$
BEGIN
  IF OLD.identity_anchor_hmac <> NEW.identity_anchor_hmac THEN
    RAISE EXCEPTION 'IDENTITY_ANCHOR_IMMUTABLE' USING ERRCODE = '23514';
  END IF;
  IF OLD.profile_completed_at IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM identity.privileged_op_guard WHERE op = 'OPS_CORRECTION' AND target_id = NEW.id) THEN
    IF NEW.dob IS DISTINCT FROM OLD.dob
       OR NEW.citizenship_country IS DISTINCT FROM OLD.citizenship_country
       OR NEW.residence_country IS DISTINCT FROM OLD.residence_country
       OR NEW.profile_completed_at IS DISTINCT FROM OLD.profile_completed_at
       OR NEW.minor_notice_ack_at IS DISTINCT FROM OLD.minor_notice_ack_at
       OR NEW.minor_notice_copy_sha256 IS DISTINCT FROM OLD.minor_notice_copy_sha256 THEN
      RAISE EXCEPTION 'COMPLETED_PROFILE_FIELDS_IMMUTABLE' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
ALTER TABLE identity.privileged_op_guard
  DROP CONSTRAINT privileged_op_guard_op_check,
  ADD CONSTRAINT privileged_op_guard_op_check CHECK ((op = ANY (ARRAY['DELETE_ACCOUNT'::text, 'OPS_CORRECTION'::text])));
REVOKE SELECT (minor_reack_required_at) ON identity.applicant FROM ops_api;
ALTER TABLE identity.applicant
  DROP CONSTRAINT chk_minor_reack_pending,
  DROP CONSTRAINT chk_completed_minor_ack,
  ADD CONSTRAINT chk_completed_minor_ack CHECK (((profile_completed_at IS NULL) OR (dob <= (((profile_completed_at AT TIME ZONE 'UTC'::text))::date - '18 years'::interval)) OR (minor_notice_ack_at IS NOT NULL))),
  DROP COLUMN minor_reack_required_at;
RESET ROLE;
