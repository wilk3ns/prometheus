-- migrate:up
-- T6 M-C3 part 4 (M3 manual resolution; architect M-C3 scope P4 item 1). 0001-0023 are FROZEN. Additive only; no table, no new grant: ops_api_server inherits app_core and already holds exactly what the
-- application actions need (apps.application, apps.checklist_item, commerce.settlement_obligation, msg.conversation_*), as t6-mc3-p4-grants.it.ts proves.
--   1  vault.api_override_document: the manual document override (docs/08 Module 3 "Approve Manually (Override AI)"), behind its step-up proof (DOC_OVERRIDE), in the shape of the 0020 wrappers
--   2  msg.guard_human_message: a staff reply is written only while the human takeover of the thread is active, by an ACTIVE admin whose role holds APPLICANT_MESSAGE_SEND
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
RESET ROLE;

-- migrate:down
SET LOCAL ROLE migrator;
DO $$ BEGIN   -- down guard: a document the override decided and a staff message are history this migration guards; they are never unguarded silently
  IF EXISTS (SELECT 1 FROM vault.document WHERE report_json ? 'ops_override')
     OR EXISTS (SELECT 1 FROM msg.conversation_message WHERE direction = 'OUTBOUND_HUMAN') THEN
    RAISE EXCEPTION '0024_DOWN_BLOCKED_MANUAL_RESOLUTION_STATE'; END IF;
END $$;
DROP TRIGGER trg_human_message_guard ON msg.conversation_message;
DROP FUNCTION msg.guard_human_message();
DROP FUNCTION vault.api_override_document(uuid, char, uuid, text);
RESET ROLE;
