-- migrate:up
-- T8, before P15 (ARCHITECT-OPS-WRITE-SURFACE-0044). 0001-0043 are FROZEN; this only adds. The ops-api login holds raw column grants its routes need; a compromised ops-api could write any value there.
-- Each fence below re-checks, against rows the login cannot write, that the statement is one the routes make. Every refusal is 42501; a session that is not the ops-api's is never judged.
--   1  apps.guard_application_ops: the transitions of the four routes, nothing else. It could mark any application SUBMITTED.
--   2  apps.guard_checklist_item_ops: an item is validated, waived or reopened by a person who may, or by a document override of this transaction. The gate of 1 counts these items.
--   3  apps.guard_correction_request_ops: VERIFIED by an approved replacement, nothing else.
--   4  compliance.guard_attestation_ops_insert: the evidence of a submission (never deletable) only beside the submission itself.
--   5  commerce.guard_so_ops_insert: the step-up of a refund mail counts only while the admin's role holds the capability.
--   6  ops.admin_audit_log: no choice of id or time, and a row names a step-up only if this transaction consumed it.
--   7  apps.guard_curator_request_ops: no request as the breaker, and none without the step-up of this transaction.
--   8  ops.guard_ticket_ops_update: a closed ticket is final, and a named active admin moves an open one.
-- Which guard answers for which grant is in db/ops-api-write-surface.json, enforced by db:verify. Rolling this back reopens every hole it closes.
SET LOCAL ROLE migrator;

-- 1. ---------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION apps.guard_application_ops() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE v_changed text[]; v_open boolean;
BEGIN
  IF NOT ops.session_is_ops_api() THEN RETURN NEW; END IF;
  -- a SUBMITTED row is not even touched: updated_at = now() on it is what 4 reads as "submitted by this transaction"
  IF OLD.status = 'SUBMITTED' AND NEW.updated_at IS DISTINCT FROM OLD.updated_at THEN
    RAISE EXCEPTION 'APPLICATION_TRANSITION_FORBIDDEN' USING ERRCODE = '42501'; END IF;
  v_changed := ARRAY(SELECT f FROM unnest(ARRAY['status', 'submitted_at', 'swap_locked_at', 'external_application_ref', 'receipt_document_id', 'eligibility_verdict', 'blueprint_attempt',
                                                'resolve_requested_at', 'next_portal_reminder_at']) f WHERE to_jsonb(NEW) -> f IS DISTINCT FROM to_jsonb(OLD) -> f);
  IF v_changed = '{}' THEN RETURN NEW; END IF;    -- a row lock, updated_at, the snapshot of a corrected minor
  -- countOpenMandatoryIn (checklist-store.ts)
  v_open := EXISTS (SELECT 1 FROM apps.checklist_item i
                     WHERE i.application_id = NEW.id AND i.is_mandatory AND i.phase = 'SUBMISSION' AND i.status NOT IN ('VALIDATED', 'WAIVED'));
  -- the readiness follows the checklist (syncReadinessIn)
  IF v_changed <@ ARRAY['status']
     AND ((OLD.status = 'COLLECTING_DOCS' AND NEW.status = 'READY_TO_SUBMIT' AND NOT v_open)
          OR (OLD.status = 'READY_TO_SUBMIT' AND NEW.status = 'COLLECTING_DOCS' AND v_open AND OLD.swap_locked_at IS NULL)) THEN RETURN NEW; END IF;
  -- an operator records the submission of a student who generated the pack
  IF v_changed <@ ARRAY['status', 'submitted_at', 'external_application_ref', 'receipt_document_id']
     AND OLD.status IN ('READY_TO_SUBMIT', 'COLLECTING_DOCS') AND NEW.status = 'SUBMITTED' AND OLD.swap_locked_at IS NOT NULL AND OLD.submitted_at IS NULL
     AND NEW.submitted_at BETWEEN now() - interval '10 minutes' AND now() + interval '10 minutes'    -- the application's clock
     AND NEW.receipt_document_id IS NULL AND NOT v_open THEN RETURN NEW; END IF;
  -- its portal check-in
  IF v_changed <@ ARRAY['next_portal_reminder_at'] AND NEW.status = 'SUBMITTED' AND NEW.next_portal_reminder_at > now() THEN RETURN NEW; END IF;
  -- an application the pipeline could not resolve is closed
  IF v_changed <@ ARRAY['status', 'eligibility_verdict'] AND OLD.status = 'OPS_REVIEW_REQ' AND NEW.status = 'CANCELLED_INELIGIBLE' AND NEW.eligibility_verdict = 'INELIGIBLE' THEN RETURN NEW; END IF;
  -- or resolved again, once its run is dead (RE_RESOLVE_STUCK_AFTER_MS, re-resolve.ts)
  IF v_changed <@ ARRAY['status', 'blueprint_attempt', 'resolve_requested_at'] AND NEW.status = 'PAID_RESOLVING_REQ'
     AND NEW.blueprint_attempt = OLD.blueprint_attempt + 1 AND NEW.resolve_requested_at = now()
     AND (OLD.status = 'OPS_REVIEW_REQ'
          OR (OLD.status = 'PAID_RESOLVING_REQ' AND coalesce(OLD.resolve_requested_at, OLD.created_at) <= now() - interval '40 minutes')) THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'APPLICATION_TRANSITION_FORBIDDEN' USING ERRCODE = '42501';
END $$;
REVOKE ALL ON FUNCTION apps.guard_application_ops() FROM PUBLIC;
CREATE TRIGGER trg_application_ops_guard BEFORE UPDATE ON apps.application FOR EACH ROW EXECUTE FUNCTION apps.guard_application_ops();

-- 2. ---------------------------------------------------------------------------------------------------------------------------
-- The insert half and the is_mandatory rule are those of 0043; the trigger fired on is_mandatory only.
CREATE OR REPLACE FUNCTION apps.guard_checklist_item_ops() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE v_app apps.application%ROWTYPE; v_same_link boolean; v_same_waiver boolean;
BEGIN
  IF NOT ops.session_is_ops_api() THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.is_mandatory IS DISTINCT FROM OLD.is_mandatory THEN
      IF OLD.is_mandatory THEN RAISE EXCEPTION 'CHECKLIST_MANDATORY_ONLY_ADDED' USING ERRCODE = '42501'; END IF;
      IF NOT EXISTS (SELECT 1 FROM apps.application p JOIN identity.applicant a ON a.id = p.applicant_id
                      WHERE p.id = NEW.application_id AND a.minor_reack_required_at = now()) THEN
        RAISE EXCEPTION 'CHECKLIST_ITEM_FORBIDDEN' USING ERRCODE = '42501'; END IF;
    END IF;
    v_same_link := NEW.linked_document_id IS NOT DISTINCT FROM OLD.linked_document_id;
    v_same_waiver := (NEW.waiver_reason, NEW.waived_by_admin_id, NEW.waived_at) IS NOT DISTINCT FROM (OLD.waiver_reason, OLD.waived_by_admin_id, OLD.waived_at);
    IF NEW.status = OLD.status AND v_same_link AND v_same_waiver THEN RETURN NEW; END IF;
    SELECT * INTO v_app FROM apps.application a WHERE a.id = NEW.application_id;
    -- a person waives an open item of an open application
    IF OLD.status IN ('MISSING', 'NEEDS_REVISION') AND NEW.status = 'WAIVED' AND NEW.waived_at = now() AND v_same_link
       AND v_app.status IN ('COLLECTING_DOCS', 'READY_TO_SUBMIT')
       AND EXISTS (SELECT 1 FROM ops.admin_user u WHERE u.id = NEW.waived_by_admin_id AND u.status = 'ACTIVE' AND ops.role_may(u.role, 'APPLICATION_OPS_WORK')) THEN RETURN NEW; END IF;
    -- everything else is an effect of a document override: only vault.api_override_document writes ops_override = APPROVED, and updated_at = now() says "in this transaction"
    IF v_app.swap_locked_at IS NULL THEN
      -- the approved document is linked to the items of its own slot (domain/linkability.ts)
      IF NEW.linked_document_id IS NOT NULL AND NEW.status IN ('VALIDATED', 'NEEDS_REVISION') AND OLD.status <> 'WAIVED' AND v_same_waiver
         AND v_app.status IN ('COLLECTING_DOCS', 'READY_TO_SUBMIT')
         AND EXISTS (SELECT 1 FROM vault.document d WHERE d.id = NEW.linked_document_id AND d.slot_group_id = NEW.slot_group_id AND d.applicant_id = v_app.applicant_id
                        AND d.validation_status = 'VALIDATED' AND d.updated_at = now() AND d.report_json ->> 'ops_override' = 'APPROVED') THEN RETURN NEW; END IF;
      -- the translation of the prior degree is waived, or its waiver taken back (domain/translation-waiver.ts; the codes are TRANSLATION_OF_PRIOR_DEGREE_CODES)
      IF NEW.requirement_code = 'OFFICIAL_TRANSLATION_DEGREE_TRANSCRIPT' AND v_same_link
         AND v_app.status IN ('PAID_RESOLVING_REQ', 'OPS_REVIEW_REQ', 'COLLECTING_DOCS', 'READY_TO_SUBMIT')
         AND ((OLD.status IN ('MISSING', 'NEEDS_REVISION') AND NEW.status = 'WAIVED' AND NEW.waived_by_admin_id IS NULL
               AND NEW.waiver_reason = 'INSTRUCTION_LANGUAGE_ACCEPTED' AND NEW.waived_at = now())
              OR (OLD.status = 'WAIVED' AND OLD.waived_by_admin_id IS NULL AND OLD.waiver_reason = 'INSTRUCTION_LANGUAGE_ACCEPTED'
                  AND NEW.status = CASE WHEN OLD.linked_document_id IS NULL THEN 'MISSING' ELSE 'NEEDS_REVISION' END
                  AND NEW.waiver_reason IS NULL AND NEW.waived_by_admin_id IS NULL AND NEW.waived_at IS NULL))
         AND EXISTS (SELECT 1 FROM vault.document d WHERE d.applicant_id = v_app.applicant_id
                        AND d.validation_status = 'VALIDATED' AND d.updated_at = now() AND d.report_json ->> 'ops_override' = 'APPROVED') THEN RETURN NEW; END IF;
    END IF;
    RAISE EXCEPTION 'CHECKLIST_ITEM_FORBIDDEN' USING ERRCODE = '42501';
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
DROP TRIGGER trg_checklist_item_ops_guard ON apps.checklist_item;
CREATE TRIGGER trg_checklist_item_ops_guard BEFORE INSERT OR UPDATE ON apps.checklist_item FOR EACH ROW EXECUTE FUNCTION apps.guard_checklist_item_ops();

-- 3. ---------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION apps.guard_correction_request_ops() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF NOT ops.session_is_ops_api() THEN RETURN NEW; END IF;
  IF OLD.status = 'OPEN' AND NEW.status = 'VERIFIED' AND NEW.resolved_at = now() AND OLD.expires_at > now()
     AND EXISTS (SELECT 1 FROM vault.document d JOIN apps.checklist_item i ON i.slot_group_id = d.slot_group_id JOIN apps.application a ON a.id = i.application_id AND a.applicant_id = d.applicant_id
                  WHERE d.id = NEW.replacement_document_id AND i.id = OLD.checklist_item_id AND d.created_at > OLD.created_at
                    AND d.validation_status = 'VALIDATED' AND d.updated_at = now() AND d.report_json ->> 'ops_override' = 'APPROVED') THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'CORRECTION_REQUEST_FORBIDDEN' USING ERRCODE = '42501';
END $$;
REVOKE ALL ON FUNCTION apps.guard_correction_request_ops() FROM PUBLIC;
CREATE TRIGGER trg_dcr_ops_guard BEFORE UPDATE ON apps.document_correction_request FOR EACH ROW EXECUTE FUNCTION apps.guard_correction_request_ops();

-- 4. ---------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION compliance.guard_attestation_ops_insert() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF NOT ops.session_is_ops_api() THEN RETURN NEW; END IF;
  IF NEW.kind IS DISTINCT FROM 'STAGE6_SUBMITTED' THEN RAISE EXCEPTION 'ATTESTATION_KIND_FORBIDDEN' USING ERRCODE = '42501'; END IF;
  IF (CASE WHEN jsonb_typeof(NEW.items_json) = 'array' THEN jsonb_array_length(NEW.items_json) = 1 END)
     AND NEW.cardholder_email IS NULL AND NEW.guardian_name IS NULL AND NEW.guardian_email IS NULL AND NEW.vos_55_email_delivered_at IS NULL
     AND EXISTS (SELECT 1 FROM apps.application a
                  WHERE a.id::text = NEW.items_json -> 0 ->> 'application_id' AND a.order_id = NEW.order_id
                    AND a.status = 'SUBMITTED' AND a.updated_at = now() AND a.submitted_at = NEW.signed_at_utc) THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'ATTESTATION_ROW_FORBIDDEN' USING ERRCODE = '42501';
END $$;

-- 5. ---------------------------------------------------------------------------------------------------------------------------
-- The body of 0043; the role is asked too.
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
                        AND u.status = 'ACTIVE' AND ops.role_may(u.role, 'OPS_MAIL_RESEND')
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

-- 6. ---------------------------------------------------------------------------------------------------------------------------
-- INSERT whole, then by column: a revoke by column does nothing under a grant on the table. The columns are those of KyselyAdminStore.insertAudit.
REVOKE INSERT ON ops.admin_audit_log FROM ops_api;
GRANT INSERT (event_uuid, admin_user_id, admin_role, action, target_type, target_id, before_json, after_json, reason, step_up_challenge_sha256, ip_hmac) ON ops.admin_audit_log TO ops_api;
CREATE FUNCTION ops.guard_audit_ops_insert() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF NOT ops.session_is_ops_api() THEN RETURN NEW; END IF;
  IF NEW.step_up_challenge_sha256 IS NULL
     OR EXISTS (SELECT 1 FROM ops.admin_webauthn_challenge c
                 WHERE c.challenge_sha256 = NEW.step_up_challenge_sha256 AND c.admin_user_id = NEW.admin_user_id AND c.consumed_at = now()) THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'AUDIT_ROW_FORBIDDEN' USING ERRCODE = '42501';
END $$;
REVOKE ALL ON FUNCTION ops.guard_audit_ops_insert() FROM PUBLIC;
CREATE TRIGGER trg_admin_audit_ops_guard BEFORE INSERT ON ops.admin_audit_log FOR EACH ROW EXECUTE FUNCTION ops.guard_audit_ops_insert();

-- 7. ---------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION apps.guard_curator_request_ops() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF NOT ops.session_is_ops_api() THEN RETURN NEW; END IF;
  IF NEW.source = 'BACKOFFICE'
     AND EXISTS (SELECT 1 FROM ops.admin_webauthn_challenge c
                  WHERE c.challenge_sha256 = NEW.step_up_challenge_sha256 AND c.admin_user_id = NEW.requested_by_admin_id AND c.consumed_at = now()) THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'CURATOR_REQUEST_FORBIDDEN' USING ERRCODE = '42501';
END $$;
REVOKE ALL ON FUNCTION apps.guard_curator_request_ops() FROM PUBLIC;
CREATE TRIGGER trg_wcr_ops_guard BEFORE INSERT ON apps.wiki_curator_request FOR EACH ROW EXECUTE FUNCTION apps.guard_curator_request_ops();

-- 8. ---------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION ops.guard_ticket_ops_update() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF NOT ops.session_is_ops_api() THEN RETURN NEW; END IF;
  IF (NEW.status, NEW.assignee_admin_id, NEW.resolution_note, NEW.resolved_by_admin_id, NEW.resolved_at)
     IS NOT DISTINCT FROM (OLD.status, OLD.assignee_admin_id, OLD.resolution_note, OLD.resolved_by_admin_id, OLD.resolved_at) THEN RETURN NEW; END IF;    -- another raise of the same ticket
  IF OLD.status = 'OPEN' AND NEW.status = 'IN_PROGRESS'
     AND (NEW.resolution_note, NEW.resolved_by_admin_id, NEW.resolved_at) IS NOT DISTINCT FROM (OLD.resolution_note, OLD.resolved_by_admin_id, OLD.resolved_at)
     AND EXISTS (SELECT 1 FROM ops.admin_user u WHERE u.id = NEW.assignee_admin_id AND u.status = 'ACTIVE') THEN RETURN NEW; END IF;
  IF OLD.status IN ('OPEN', 'IN_PROGRESS') AND NEW.status IN ('RESOLVED', 'DISMISSED') AND NEW.resolved_at = now() AND NEW.resolution_note IS NOT NULL
     AND NEW.assignee_admin_id IS NOT DISTINCT FROM OLD.assignee_admin_id
     AND (EXISTS (SELECT 1 FROM ops.admin_user u WHERE u.id = NEW.resolved_by_admin_id AND u.status = 'ACTIVE')
          OR (NEW.resolved_by_admin_id IS NULL AND OLD.auto_resolvable AND NEW.status = 'RESOLVED')) THEN RETURN NEW; END IF;    -- the second is ops.ticket_auto_resolve
  RAISE EXCEPTION 'TICKET_TRANSITION_FORBIDDEN' USING ERRCODE = '42501';
END $$;
REVOKE ALL ON FUNCTION ops.guard_ticket_ops_update() FROM PUBLIC;
CREATE TRIGGER trg_ticket_ops_guard BEFORE UPDATE ON ops.discrepancy_ticket FOR EACH ROW EXECUTE FUNCTION ops.guard_ticket_ops_update();

RESET ROLE;

-- migrate:down
SET LOCAL ROLE migrator;
DROP TRIGGER trg_ticket_ops_guard ON ops.discrepancy_ticket;
DROP FUNCTION ops.guard_ticket_ops_update();

DROP TRIGGER trg_wcr_ops_guard ON apps.wiki_curator_request;
DROP FUNCTION apps.guard_curator_request_ops();

DROP TRIGGER trg_admin_audit_ops_guard ON ops.admin_audit_log;
DROP FUNCTION ops.guard_audit_ops_insert();
REVOKE INSERT (event_uuid, admin_user_id, admin_role, action, target_type, target_id, before_json, after_json, reason, step_up_challenge_sha256, ip_hmac) ON ops.admin_audit_log FROM ops_api;
GRANT INSERT ON ops.admin_audit_log TO ops_api;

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

CREATE OR REPLACE FUNCTION compliance.guard_attestation_ops_insert() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF NEW.kind IS DISTINCT FROM 'STAGE6_SUBMITTED' AND ops.session_is_ops_api() THEN
    RAISE EXCEPTION 'ATTESTATION_KIND_FORBIDDEN' USING ERRCODE = '42501'; END IF;
  RETURN NEW;
END $$;

DROP TRIGGER trg_dcr_ops_guard ON apps.document_correction_request;
DROP FUNCTION apps.guard_correction_request_ops();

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
DROP TRIGGER trg_checklist_item_ops_guard ON apps.checklist_item;
CREATE TRIGGER trg_checklist_item_ops_guard BEFORE INSERT OR UPDATE OF is_mandatory ON apps.checklist_item FOR EACH ROW EXECUTE FUNCTION apps.guard_checklist_item_ops();

DROP TRIGGER trg_application_ops_guard ON apps.application;
DROP FUNCTION apps.guard_application_ops();
RESET ROLE;
