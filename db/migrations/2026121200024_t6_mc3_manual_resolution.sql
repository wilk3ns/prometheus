-- migrate:up
-- T6 M-C3 part 4 (M3 manual resolution; architect M-C3 scope P4 item 1). 0001-0023 are FROZEN. Additive only; no table, no new grant: ops_api_server inherits app_core and already holds exactly what the
-- application actions need (apps.application, apps.checklist_item, commerce.settlement_obligation, msg.conversation_*), as t6-mc3-p4-grants.it.ts proves.
--   1  vault.api_override_document: the manual document override (docs/08 Module 3 "Approve Manually (Override AI)"), behind its step-up proof (DOC_OVERRIDE), in the shape of the 0020 wrappers
--   2  msg.guard_human_message: a staff reply is written only while the human takeover of the thread is active, by an ACTIVE admin whose role holds APPLICANT_MESSAGE_SEND
--   3  commerce.api_mint_promo: the partner / ambassador code mint behind its step-up proof (PROMO_MINT), with a BEFORE INSERT guard that refuses those two kinds from any other writer and a
--      BEFORE UPDATE/DELETE guard that refuses an ops-api session any rewrite of a code (ops_api_server inherits app_core's table grant; this is the cheap fence until the T8 role split)
--   4  commerce.settlement_obligation.swap_unlocked_at: the dispute-swap unlock is its own marker (the admin is on the audit row); `chargeback_activated_at` (the CB-06 numerator) is never rewritten
SET LOCAL ROLE migrator;

-- 1. the override moves a document the pipeline PARKED for a human (NEEDS_HUMAN_GLANCE) and nothing else: a VALIDATED document is already approved, a REJECTED one has lost its bytes (a
-- refused document keeps none), so an approval of either has nothing to stand on. APPROVE needs the sanitised object; REJECT drops every object reference exactly as the pipeline's own
-- refusal does, so the blob-lifecycle trigger queues the erasure. The applications that own the slot are linked by the caller in the same transaction (the checklist is the apps module's).
CREATE FUNCTION vault.api_override_document(p_admin_id uuid, p_challenge_sha char(64), p_document_id uuid, p_decision text) RETURNS text
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_status text; v_clean text;
BEGIN
  PERFORM ops.assert_step_up_in_tx(p_admin_id, p_challenge_sha, 'DOC_OVERRIDE');
  IF p_decision IS NULL OR p_decision NOT IN ('APPROVE', 'REJECT') THEN
    RAISE EXCEPTION 'OVERRIDE_DECISION_INVALID' USING ERRCODE = '22023'; END IF;
  SELECT d.validation_status, d.clean_blob INTO v_status, v_clean FROM vault.document d WHERE d.id = p_document_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'DOCUMENT_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  IF v_status <> 'NEEDS_HUMAN_GLANCE' THEN RAISE EXCEPTION 'OVERRIDE_STATE_%', v_status USING ERRCODE = '55000'; END IF;
  IF p_decision = 'APPROVE' THEN
    IF v_clean IS NULL THEN RAISE EXCEPTION 'OVERRIDE_NO_CLEAN_OBJECT' USING ERRCODE = '55000'; END IF;
    UPDATE vault.document
       SET validation_status = 'VALIDATED', effects_done_at = pg_catalog.now(), updated_at = pg_catalog.now(),
           report_json = pg_catalog.jsonb_set(report_json, '{reason_codes}', '[]'::jsonb) || pg_catalog.jsonb_build_object('ops_override', 'APPROVED')
     WHERE id = p_document_id;
  ELSE
    UPDATE vault.document
       SET validation_status = 'REJECTED', extracted_text = NULL, icao_mrz_hmac = NULL, expires_on = NULL, clean_blob = NULL, preview_blob = NULL,
           updated_at = pg_catalog.now(), report_json = report_json || pg_catalog.jsonb_build_object('ops_override', 'REJECTED')
     WHERE id = p_document_id;
  END IF;
  RETURN p_decision;
END $$;
REVOKE ALL ON FUNCTION vault.api_override_document(uuid, char, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vault.api_override_document(uuid, char, uuid, text) TO ops_api;

-- 2. a staff message to a student exists only inside a takeover (docs/08 Module 3: the operator "types replies directly" once the AI is muted). The check is on the row, not on the route, so no
-- other writer can post as a human into a thread the counselor still owns. It reads ops.admin_user and the permission table, which only a definer may.
CREATE FUNCTION msg.guard_human_message() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.direction <> 'OUTBOUND_HUMAN' THEN RETURN NEW; END IF;
  IF NOT EXISTS (SELECT 1 FROM msg.conversation_thread t
                  WHERE t.id = NEW.thread_id AND t.applicant_id = NEW.applicant_id AND t.human_takeover_active) THEN
    RAISE EXCEPTION 'HUMAN_MESSAGE_NEEDS_TAKEOVER' USING ERRCODE = '42501'; END IF;
  IF NOT EXISTS (SELECT 1 FROM ops.admin_user u
                  WHERE u.id = NEW.admin_user_id AND u.status = 'ACTIVE' AND ops.role_may(u.role, 'APPLICANT_MESSAGE_SEND')) THEN
    RAISE EXCEPTION 'HUMAN_MESSAGE_ROLE' USING ERRCODE = '42501'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_human_message_guard BEFORE INSERT ON msg.conversation_message
  FOR EACH ROW EXECUTE FUNCTION msg.guard_human_message();
REVOKE ALL ON FUNCTION msg.guard_human_message() FROM PUBLIC;

-- 3. PROMO_MINT. The discount is not an argument (the column default and CHECK pin it). A code that exists is never overwritten: the answer is CODE_TAKEN.
CREATE FUNCTION commerce.api_mint_promo(p_admin_id uuid, p_challenge_sha char(64), p_code text, p_kind text, p_beneficiary_ref text, p_bounty_cents bigint) RETURNS text
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_n integer;
BEGIN
  PERFORM ops.assert_step_up_in_tx(p_admin_id, p_challenge_sha, 'PROMO_MINT');
  IF p_kind IS NULL OR p_kind NOT IN ('IELTS_PARTNER', 'AMBASSADOR') THEN
    RAISE EXCEPTION 'PROMO_KIND_INVALID' USING ERRCODE = '22023'; END IF;
  INSERT INTO commerce.promo_code (code, kind, beneficiary_ref, partner_bounty_cents)
    VALUES (p_code, p_kind, p_beneficiary_ref, p_bounty_cents) ON CONFLICT (code) DO NOTHING;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN CASE WHEN v_n = 1 THEN 'MINTED' ELSE 'CODE_TAKEN' END;
END $$;
REVOKE ALL ON FUNCTION commerce.api_mint_promo(uuid, char, text, text, text, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commerce.api_mint_promo(uuid, char, text, text, text, bigint) TO ops_api;

CREATE FUNCTION commerce.guard_promo_code_insert() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.kind IN ('IELTS_PARTNER', 'AMBASSADOR') AND current_user <> 'migrator' THEN
    RAISE EXCEPTION 'PROMO_MINT_NEEDS_STEP_UP' USING ERRCODE = '42501'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_promo_code_insert_guard BEFORE INSERT ON commerce.promo_code
  FOR EACH ROW EXECUTE FUNCTION commerce.guard_promo_code_insert();

-- a code is never re-activated, re-priced or deleted by an ops-api session (session_user too: a SET ROLE to app_core must not shed the check)
CREATE FUNCTION commerce.guard_promo_code_rewrite() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = session_user AND r.rolsuper)   -- a superuser login is the operator's, not the ops-api's
     AND (pg_catalog.pg_has_role(session_user, 'ops_api', 'MEMBER') OR pg_catalog.pg_has_role(current_user, 'ops_api', 'USAGE')) THEN
    RAISE EXCEPTION 'PROMO_CODE_IMMUTABLE_FOR_OPS_API' USING ERRCODE = '42501'; END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
CREATE TRIGGER trg_promo_code_rewrite_guard BEFORE UPDATE OR DELETE ON commerce.promo_code
  FOR EACH ROW EXECUTE FUNCTION commerce.guard_promo_code_rewrite();
REVOKE ALL ON FUNCTION commerce.guard_promo_code_insert() FROM PUBLIC;
REVOKE ALL ON FUNCTION commerce.guard_promo_code_rewrite() FROM PUBLIC;

-- 4. the swap-unlock marker (reviewer M-6)
ALTER TABLE commerce.settlement_obligation ADD COLUMN swap_unlocked_at timestamptz;
RESET ROLE;

-- migrate:down
SET LOCAL ROLE migrator;
DO $$ BEGIN   -- down guard: a document the override decided and a staff message are history this migration guards; they are never unguarded silently
  IF EXISTS (SELECT 1 FROM vault.document WHERE report_json ? 'ops_override')
     OR EXISTS (SELECT 1 FROM msg.conversation_message WHERE direction = 'OUTBOUND_HUMAN')
     OR EXISTS (SELECT 1 FROM commerce.settlement_obligation WHERE swap_unlocked_at IS NOT NULL) THEN
    RAISE EXCEPTION '0024_DOWN_BLOCKED_MANUAL_RESOLUTION_STATE'; END IF;
END $$;
ALTER TABLE commerce.settlement_obligation DROP COLUMN swap_unlocked_at;
DROP TRIGGER trg_promo_code_rewrite_guard ON commerce.promo_code;
DROP TRIGGER trg_promo_code_insert_guard ON commerce.promo_code;
DROP FUNCTION commerce.guard_promo_code_rewrite();
DROP FUNCTION commerce.guard_promo_code_insert();
DROP FUNCTION commerce.api_mint_promo(uuid, char, text, text, text, bigint);
DROP TRIGGER trg_human_message_guard ON msg.conversation_message;
DROP FUNCTION msg.guard_human_message();
DROP FUNCTION vault.api_override_document(uuid, char, uuid, text);
RESET ROLE;
