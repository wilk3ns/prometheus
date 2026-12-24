-- migrate:up
-- T8 gate R5 (REVIEWER-R5-C1 R5-H1, R5-M2; ARCHITECT-R5-C1 M-2). 0001-0041 are FROZEN; this only adds.
--   1  commerce.guard_so_ops_insert: an obligation the ops-api login inserts is the row its own routes write, key and status included. A CLOSE_ORDER is one only for an order of the student whom THIS
--      transaction corrected into a minor. A free dedupe_key would let the login squat on the key of an obligation of the core (`close:<order>`, `mail:refund:<item>`) and suppress it.
--   2  apps.guard_checklist_item_ops: what 0040 granted on apps.checklist_item is fenced to the same correction. An item is made mandatory, never optional.
--   3  ops.step_up_submission no longer dies with its challenge: the ops-api may delete a challenge, and with it went the bytes and the FAIL verdict that accuse it. The core purges both after 30 days.
-- N-1: the fences refuse nothing the older ops-api does. An older core never purges the submissions: they wait for the new one.
SET LOCAL ROLE migrator;

-- 1. ------------------------------------------------------------------------------------------------------------------------------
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

-- 2. ------------------------------------------------------------------------------------------------------------------------------
-- The correction offers every item of the application's blueprint as a minor owes it (ON CONFLICT DO NOTHING drops the ones that are there). For a minor a document is mandatory exactly when the
-- blueprint says so, and a consent form always.
CREATE FUNCTION apps.guard_checklist_item_ops() RETURNS trigger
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
REVOKE ALL ON FUNCTION apps.guard_checklist_item_ops() FROM PUBLIC;
CREATE TRIGGER trg_checklist_item_ops_guard BEFORE INSERT OR UPDATE OF is_mandatory ON apps.checklist_item FOR EACH ROW EXECUTE FUNCTION apps.guard_checklist_item_ops();

-- 3. ------------------------------------------------------------------------------------------------------------------------------
-- No delete guard on the challenge instead: a trigger sees the snapshot of its caller, and the login picks its own isolation level.
ALTER TABLE ops.step_up_submission DROP CONSTRAINT step_up_submission_challenge_sha256_fkey;

-- Nothing decides on a submission after its minute is over: the evidence of a consumed step-up is ops.admin_webauthn_assertion, and a FAIL is kept 30 days for whoever answers its P0.
CREATE FUNCTION ops.purge_step_up_submissions() RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE v_n integer;
BEGIN
  DELETE FROM ops.step_up_submission WHERE expires_at < now() - interval '30 days';   -- its verification goes with it
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END $$;
REVOKE ALL ON FUNCTION ops.purge_step_up_submissions() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ops.purge_step_up_submissions() TO app_core;

RESET ROLE;

-- migrate:down
SET LOCAL ROLE migrator;
DO $pre$
BEGIN
  IF EXISTS (SELECT 1 FROM ops.step_up_verification v WHERE v.verdict = 'FAIL'
                AND NOT EXISTS (SELECT 1 FROM ops.admin_webauthn_challenge c WHERE c.challenge_sha256 = v.challenge_sha256)) THEN
    RAISE EXCEPTION 'DOWN_0042_FAILED_STEP_UP_EVIDENCE: a refused step-up outlived its challenge; the older schema cannot keep it' USING ERRCODE = '55000'; END IF;
END $pre$;

DROP FUNCTION ops.purge_step_up_submissions();
DELETE FROM ops.step_up_submission s WHERE NOT EXISTS (SELECT 1 FROM ops.admin_webauthn_challenge c WHERE c.challenge_sha256 = s.challenge_sha256);
ALTER TABLE ops.step_up_submission
  ADD CONSTRAINT step_up_submission_challenge_sha256_fkey FOREIGN KEY (challenge_sha256) REFERENCES ops.admin_webauthn_challenge (challenge_sha256) ON DELETE CASCADE;

DROP TRIGGER trg_checklist_item_ops_guard ON apps.checklist_item;
DROP FUNCTION apps.guard_checklist_item_ops();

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
RESET ROLE;
