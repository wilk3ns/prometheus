-- migrate:up
-- T8 gate R5, cycle 2 (REVIEWER-R5-C2 C2-H1, C2-L1; R5-M1; ARCHITECT-R5-C2-REVISED). 0001-0042 are FROZEN; this only adds.
--   1  msg.api_set_takeover: the only way the ops-api login opens or closes a human takeover, or creates a thread. The definer rebuilds what was signed from its arguments; the grants it replaces are revoked,
--      because a trigger cannot tell the definer from a raw write (both run in the ops-api's session).
--   2  msg.guard_message_ops_insert: the login writes staff messages and nothing else. It could write a thread's AI, student and system rows, unscrubbed.
--   3  commerce.guard_so_ops_insert: the mail about a refund needs evidence of this transaction (its own step-up, or the SETTLE) AND a refund for which the mail is true.
--   4  apps.guard_checklist_item_ops: an item is made mandatory only for the student whom this transaction corrected.
-- N-1: an ops-api older than this one cannot take a conversation over (42501). Migrate first, then deploy.
SET LOCAL ROLE migrator;

-- 1. ---------------------------------------------------------------------------------------------------------------------------
-- Returns the previous state, NULL when the applicant does not exist. p_reason is the text that was signed; the audit row holds the scrubbed one. p_thread_id is not signed: the caller's id generator makes it.
CREATE FUNCTION msg.api_set_takeover(p_admin_id uuid, p_challenge_sha character, p_thread_id uuid, p_applicant_id uuid, p_active boolean, p_reason_code text, p_reason text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE v_was boolean;
BEGIN
  PERFORM ops.assert_step_up_bound(p_admin_id, p_challenge_sha, 'HUMAN_TAKEOVER', format('{"active":%s,"applicant_id":%s,"reason":%s,"reason_code":%s}',
    to_json(p_active)::text, to_json(p_applicant_id::text)::text, to_json(p_reason)::text, to_json(p_reason_code)::text));
  IF p_thread_id IS NULL THEN RAISE EXCEPTION 'TAKEOVER_ARGS_INVALID' USING ERRCODE = '22023'; END IF;
  IF NOT EXISTS (SELECT 1 FROM identity.applicant a WHERE a.id = p_applicant_id) THEN RETURN NULL; END IF;
  INSERT INTO msg.conversation_thread (id, applicant_id) VALUES (p_thread_id, p_applicant_id) ON CONFLICT (applicant_id) DO NOTHING;
  SELECT t.human_takeover_active INTO v_was FROM msg.conversation_thread t WHERE t.applicant_id = p_applicant_id FOR UPDATE;
  IF v_was IS DISTINCT FROM p_active THEN
    UPDATE msg.conversation_thread
       SET human_takeover_active = p_active,
           takeover_admin_id = CASE WHEN p_active THEN p_admin_id END,
           takeover_started_at = CASE WHEN p_active THEN now() END,
           takeover_reason_code = CASE WHEN p_active THEN p_reason_code END
     WHERE applicant_id = p_applicant_id;
  END IF;
  RETURN v_was;
END $$;
REVOKE ALL ON FUNCTION msg.api_set_takeover(uuid, character, uuid, uuid, boolean, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION msg.api_set_takeover(uuid, character, uuid, uuid, boolean, text, text) TO ops_api;

-- INSERT whole: a revoke by column does nothing under a grant on the table. SELECT and UPDATE (last_message_at) stay: a staff message needs them.
REVOKE INSERT ON msg.conversation_thread FROM ops_api;
REVOKE UPDATE (human_takeover_active, takeover_admin_id, takeover_started_at, takeover_reason_code) ON msg.conversation_thread FROM ops_api;

-- 2. ---------------------------------------------------------------------------------------------------------------------------
-- The key prefix is OPS_KEY_PREFIX of msg/domain/message-keys.ts. That the thread is taken over, and by whom it may be written, is msg.guard_human_message (0024).
CREATE FUNCTION msg.guard_message_ops_insert() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF NOT ops.session_is_ops_api() THEN RETURN NEW; END IF;
  IF NEW.direction = 'OUTBOUND_HUMAN' AND NEW.channel = 'OPS_CONSOLE' AND NEW.provider_msg_id IS NULL AND NEW.idempotency_key LIKE 'ops:%'
     AND NEW.model_provider IS NULL AND NEW.model_version IS NULL AND NEW.prompt_version IS NULL AND NEW.grounded_sources_json IS NULL
     AND NEW.claim_validator_result = 'NOT_APPLICABLE' THEN
    NEW.created_at := now();
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'MESSAGE_ROW_FORBIDDEN' USING ERRCODE = '42501';
END $$;
REVOKE ALL ON FUNCTION msg.guard_message_ops_insert() FROM PUBLIC;
CREATE TRIGGER trg_message_ops_guard BEFORE INSERT ON msg.conversation_message FOR EACH ROW EXECUTE FUNCTION msg.guard_message_ops_insert();

-- 3. ---------------------------------------------------------------------------------------------------------------------------
-- The refund and close branches are those of 0042.
CREATE OR REPLACE FUNCTION commerce.guard_so_ops_insert() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE v_template text; v_rest text; v_src uuid;
BEGIN
  IF NOT ops.session_is_ops_api() THEN RETURN NEW; END IF;
  CASE
    WHEN NEW.kind = 'PARTIAL_REFUND' THEN      -- a manual refund; commerce.guard_refund_obligation ties the rest of the row to its request
      IF NEW.dedupe_key = 'refund:ops:' || NEW.refund_approval_request_id AND NEW.status = 'AWAITING_APPROVAL' THEN RETURN NEW; END IF;
    WHEN NEW.kind = 'CLOSE_ORDER' AND NEW.reason_code = 'MINOR_REATTEST' THEN
      -- minor_reack_required_at = now(): only the payload-bound profile correction writes that column, so it says "corrected by this transaction"
      IF NEW.dedupe_key = 'close:' || NEW.order_id AND NEW.status = 'PENDING' AND NEW.amount_eur_cents IS NULL AND NEW.payment_intent_id IS NULL
         AND NEW.order_item_id IS NULL AND NEW.refund_approval_request_id IS NULL
         AND EXISTS (SELECT 1 FROM commerce."order" o JOIN identity.applicant a ON a.id = o.applicant_id
                      WHERE o.id = NEW.order_id AND o.status IN ('PENDING_PAYMENT', 'PENDING_PARENT') AND NOT o.requires_guardian
                        AND a.minor_reack_required_at = now()) THEN RETURN NEW; END IF;
    WHEN NEW.kind = 'SEND_RECEIPT' AND NEW.reason_code IN ('FAILED_REFUND', 'MANUAL_PAYOUT') THEN
      -- the mail about ONE refund, named by the key, in a state where the template is true: the source gets there only in the transaction where the core writes its own mail, so this row suppresses none
      v_template := CASE NEW.reason_code WHEN 'FAILED_REFUND' THEN 'failed-refund' ELSE 'manual' END;
      v_rest := substr(NEW.dedupe_key, length('mail:' || v_template || ':') + 1);
      IF NEW.dedupe_key = 'mail:' || v_template || ':' || v_rest
         AND v_rest ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
         AND NEW.status = 'PENDING' AND NEW.amount_eur_cents IS NULL AND NEW.order_item_id IS NULL
         AND NEW.refund_approval_request_id IS NULL THEN
        SELECT s.id INTO v_src
          FROM commerce.settlement_obligation s JOIN commerce."order" o ON o.id = s.order_id
         WHERE s.id = v_rest::uuid AND s.order_id = NEW.order_id
           AND s.payment_intent_id IS NOT DISTINCT FROM NEW.payment_intent_id
           AND CASE v_template
                 WHEN 'failed-refund' THEN s.kind = 'FULL_REFUND' AND s.status = 'SUCCEEDED' AND o.status = 'FAILED'
                                           AND o.provider_payment_intent_id IS NOT DISTINCT FROM s.payment_intent_id
                 ELSE s.kind IN ('FULL_REFUND', 'PARTIAL_REFUND') AND s.status = 'MANUAL_PAYOUT_REQUIRED' END;
        -- and evidence of THIS transaction that the login cannot write: a consumed step-up for exactly this mail, or the audit row of the SETTLE that repaid the order
        IF FOUND AND (
             EXISTS (SELECT 1 FROM ops.admin_webauthn_challenge c JOIN ops.admin_user u ON u.id = c.admin_user_id
                      WHERE c.purpose = 'STEP_UP' AND c.action_type = 'OPS_MAIL_RESEND' AND c.consumed_at = now()
                        AND u.status = 'ACTIVE'
                        AND c.payload_sha256 = encode(sha256(convert_to(format('{"source_obligation_id":%s,"template":%s}',
                              to_json(v_src::text)::text, to_json(v_template)::text), 'UTF8')), 'hex'))
             OR (v_template = 'failed-refund' AND EXISTS (SELECT 1 FROM commerce.settlement_resolution_audit r
                      WHERE r.obligation_id = v_src AND r.action = 'SETTLE' AND r.created_at = now())))
        THEN RETURN NEW; END IF;
      END IF;
    ELSE RAISE EXCEPTION 'OBLIGATION_KIND_FORBIDDEN' USING ERRCODE = '42501';
  END CASE;
  RAISE EXCEPTION 'OBLIGATION_ROW_FORBIDDEN' USING ERRCODE = '42501';
END $$;

-- 4. ---------------------------------------------------------------------------------------------------------------------------
-- The insert half is that of 0042.
CREATE OR REPLACE FUNCTION apps.guard_checklist_item_ops() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF NOT ops.session_is_ops_api() THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.is_mandatory IS NOT DISTINCT FROM OLD.is_mandatory THEN RETURN NEW; END IF;
    IF OLD.is_mandatory THEN RAISE EXCEPTION 'CHECKLIST_MANDATORY_ONLY_ADDED' USING ERRCODE = '42501'; END IF;
    IF NOT EXISTS (SELECT 1 FROM apps.application p JOIN identity.applicant a ON a.id = p.applicant_id
                    WHERE p.id = NEW.application_id AND a.minor_reack_required_at = now()) THEN
      RAISE EXCEPTION 'CHECKLIST_ITEM_FORBIDDEN' USING ERRCODE = '42501'; END IF;
    RETURN NEW;
  END IF;
  IF NOT EXISTS (
       SELECT 1 FROM apps.application p JOIN identity.applicant a ON a.id = p.applicant_id JOIN apps.compiled_blueprint b ON b.id = p.compiled_blueprint_id
        WHERE p.id = NEW.application_id AND a.minor_reack_required_at = now()
          AND (EXISTS (SELECT 1 FROM jsonb_array_elements(b.payload_json -> 'documents') d
                        WHERE d ->> 'requirement_code' = NEW.requirement_code AND (d ->> 'is_mandatory')::boolean = NEW.is_mandatory)
               OR (NEW.is_mandatory AND EXISTS (SELECT 1 FROM jsonb_array_elements(b.payload_json -> 'minor_consents') c WHERE c ->> 'code' = NEW.requirement_code)))) THEN
    RAISE EXCEPTION 'CHECKLIST_ITEM_FORBIDDEN' USING ERRCODE = '42501'; END IF;
  RETURN NEW;
END $$;

RESET ROLE;

-- migrate:down
SET LOCAL ROLE migrator;
CREATE OR REPLACE FUNCTION apps.guard_checklist_item_ops() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF NOT ops.session_is_ops_api() THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.is_mandatory AND NOT NEW.is_mandatory THEN RAISE EXCEPTION 'CHECKLIST_MANDATORY_ONLY_ADDED' USING ERRCODE = '42501'; END IF;
    RETURN NEW;
  END IF;
  IF NOT EXISTS (
       SELECT 1 FROM apps.application p JOIN identity.applicant a ON a.id = p.applicant_id JOIN apps.compiled_blueprint b ON b.id = p.compiled_blueprint_id
        WHERE p.id = NEW.application_id AND a.minor_reack_required_at = now()
          AND (EXISTS (SELECT 1 FROM jsonb_array_elements(b.payload_json -> 'documents') d
                        WHERE d ->> 'requirement_code' = NEW.requirement_code AND (d ->> 'is_mandatory')::boolean = NEW.is_mandatory)
               OR (NEW.is_mandatory AND EXISTS (SELECT 1 FROM jsonb_array_elements(b.payload_json -> 'minor_consents') c WHERE c ->> 'code' = NEW.requirement_code)))) THEN
    RAISE EXCEPTION 'CHECKLIST_ITEM_FORBIDDEN' USING ERRCODE = '42501'; END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION commerce.guard_so_ops_insert() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF NOT ops.session_is_ops_api() THEN RETURN NEW; END IF;
  CASE
    WHEN NEW.kind = 'PARTIAL_REFUND' THEN      -- a manual refund; commerce.guard_refund_obligation ties the rest of the row to its request
      IF NEW.dedupe_key = 'refund:ops:' || NEW.refund_approval_request_id AND NEW.status = 'AWAITING_APPROVAL' THEN RETURN NEW; END IF;
    WHEN NEW.kind = 'CLOSE_ORDER' AND NEW.reason_code = 'MINOR_REATTEST' THEN
      -- minor_reack_required_at = now(): only the payload-bound profile correction writes that column, so it says "corrected by this transaction"
      IF NEW.dedupe_key = 'close:' || NEW.order_id AND NEW.status = 'PENDING' AND NEW.amount_eur_cents IS NULL AND NEW.payment_intent_id IS NULL
         AND NEW.order_item_id IS NULL AND NEW.refund_approval_request_id IS NULL
         AND EXISTS (SELECT 1 FROM commerce."order" o JOIN identity.applicant a ON a.id = o.applicant_id
                      WHERE o.id = NEW.order_id AND o.status IN ('PENDING_PAYMENT', 'PENDING_PARENT') AND NOT o.requires_guardian
                        AND a.minor_reack_required_at = now()) THEN RETURN NEW; END IF;
    WHEN NEW.kind = 'SEND_RECEIPT' AND NEW.reason_code IN ('FAILED_REFUND', 'MANUAL_PAYOUT') THEN      -- the mail about ONE obligation, named by the key
      IF NEW.status = 'PENDING' AND NEW.amount_eur_cents IS NULL AND NEW.order_item_id IS NULL AND NEW.refund_approval_request_id IS NULL
         AND EXISTS (SELECT 1 FROM commerce.settlement_obligation s
                      WHERE NEW.dedupe_key = CASE NEW.reason_code WHEN 'FAILED_REFUND' THEN 'mail:failed-refund:' ELSE 'mail:manual:' END || s.id
                        AND s.order_id IS NOT DISTINCT FROM NEW.order_id AND s.payment_intent_id IS NOT DISTINCT FROM NEW.payment_intent_id) THEN RETURN NEW; END IF;
    ELSE RAISE EXCEPTION 'OBLIGATION_KIND_FORBIDDEN' USING ERRCODE = '42501';
  END CASE;
  RAISE EXCEPTION 'OBLIGATION_ROW_FORBIDDEN' USING ERRCODE = '42501';
END $$;

DROP TRIGGER trg_message_ops_guard ON msg.conversation_message;
DROP FUNCTION msg.guard_message_ops_insert();

GRANT INSERT ON msg.conversation_thread TO ops_api;
GRANT UPDATE (human_takeover_active, takeover_admin_id, takeover_started_at, takeover_reason_code) ON msg.conversation_thread TO ops_api;
DROP FUNCTION msg.api_set_takeover(uuid, character, uuid, uuid, boolean, text, text);
RESET ROLE;
