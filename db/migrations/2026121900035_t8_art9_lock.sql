-- migrate:up
-- T8 P8a (ENG-T8 ADR-S-T8-12 Article 9 lock, F-7, A1 H-4, architect ruling "erasure ledger"). 0001-0034 are FROZEN.
--   1  vault.is_art9_special_category(code, class): the classifier. FALSE only for a code on the explicit list of the non-health rows of the requirement registry AND a document class of the
--      DocClass contract; an unknown or NULL code, a health row, or any other class is TRUE (fail closed). The list is the registry: apps/core/test/art9-lock.it.ts iterates REQUIREMENT_REGISTRY
--      and DocClass, so a registry row or a class without a line here fails the build.
--   2  vault.api_override_document, 5 arguments (F-7: the signed DocOverridePayload carries `reason`, so the definer must receive it to recompute the hash). The 4-argument function is dropped.
--      Checks, in order: 1 step-up consumed in this transaction, 2 payload hash recomputed in SQL (every document), then for an Article 9 document 3 role OPS_MANAGER / SUPER_ADMIN,
--      4 the admin's own live DOCUMENT break-glass grant on this document, 5 (APPROVE only: a rejection destroys and never exposes) the document's consent: where the document carries an
--      ART9_HEALTH_UPLOAD record, or its code is health (vault.art9_consent_required), the newest record must be granted; and for every approval the applicant is not in deletion and the clean
--      object is not queued for erasure. Then the 0024 rules (state NEEDS_HUMAN_GLANCE, a clean object for an approval). The LOCK (who may decide) and the CONSENT (is it health) are two questions:
--      an unregistered non-health code is locked but never carries a consent, so ops can decide it under a grant (reviewer H-3, architect ruling).
--   3  vault.withdraw_art9_upload(applicant, document, consent id): the withdrawal of the Article 9 consent of ONE upload (A1 H-4). Appends the granted=false consent row, rejects the document and drops
--      every object reference and derived field (so the lifecycle trigger queues the erasure), queues the three deterministic keys unconditionally, deletes the applicant's handover archives, revokes
--      every live break-glass grant on the document and writes the erasure ledger. A document of a health code WITHOUT a consent record is erased the same way but gets no consent row (none was given); its replay is answered from the ledger. Idempotent. EXECUTE: app_core only (the student's own route).
--   4  compliance.erasure_ledger + identity.delete_account_cascade: the append-only memory of an erasure (kind, subject, instant; no other data), so a restore from a backup older than an erasure can
--      replay it. Written in SQL, inside the account-deletion definer when a row was deleted and inside the withdrawal definer: no application statement changes. No grant to app_core or ops_api;
--      the retention purge is a definer too, executable by nobody but the owner and a superuser (the self-hosted CLI).
--   5  vault.document_blob_lifecycle(): a deleted document also queues its quarantine key, whose drain purges the durable validation records of the document (N-1).
SET LOCAL ROLE migrator;

-- 1. ------------------------------------------------------------------------------------------------------------------------------
-- The class argument can only ADD a lock (a class outside the DocClass list is locked). A NULL class means "no model result" (the VLM said nothing), which is the normal state of an ordinary file
-- parked for a human: it is NOT health, so NULL stays unlocked for a known non-health code (architect ruling M-1; the tranche signature is (requirement_code, doc_class)).
CREATE FUNCTION vault.is_art9_special_category(p_requirement_code text, p_doc_class text) RETURNS boolean
  LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp AS $$
  SELECT NOT (
    coalesce(p_requirement_code = ANY (ARRAY[
      'PASSPORT', 'PASSPORT_BIO', 'PASSPORT_PHOTO', 'PHOTO', 'STUDENT_PHOTO', 'CV_RESUME', 'MOTIVATION_LETTER', 'SOP',
      'HIGH_SCHOOL_CERT_FINAL', 'TRANSCRIPT_OF_RECORDS', 'HAGUE_APOSTILLE_ON_ATTESTAT', 'ELIGIBILITY_STATEMENT', 'NAWA_RECOGNITION_STATEMENT',
      'ONLINE_ENTRANCE_INTERVIEW_PASS', 'APP_FEE_PROOF_85_PLN', 'TUITION_WIRE_RECEIPT', 'BACHELOR_DIPLOMA_OR_ENROLLMENT', 'BACHELOR_TRANSCRIPT',
      'OFFICIAL_TRANSLATION_DEGREE_TRANSCRIPT', 'CGPA_STATEMENT', 'COURSE_DESCRIPTIONS_SYLLABUS', 'RECOMMENDATION_LETTER', 'GRE_GENERAL',
      'ENGLISH_B2_CERTIFICATE', 'ENGLISH_CERT_OR_EMI_LETTER', 'ALL_ORIGINAL_DOCS_AND_VISA', 'MINOR_PARENTAL_CONSENT_WUT', 'NFZ_PARENT_CONSENT',
      'NAWA_SYRENA_GUARDIAN_DECLARATION']::text[]), false)
    AND (p_doc_class IS NULL OR p_doc_class = ANY (ARRAY['PASSPORT_BIO', 'NATIONAL_ID', 'TRANSCRIPT', 'DIPLOMA', 'CERTIFICATE', 'LETTER', 'PHOTO', 'OTHER']::text[]))
  ) $$;
REVOKE ALL ON FUNCTION vault.is_art9_special_category(text, text) FROM PUBLIC;

-- The consent question: does an upload of this code carry an Art. 9 consent? Equal to the TS `isHealthLike` (the registry's health rows, and an unclassified code with a health token): the apps tests iterate
-- the registry and one sample per token. A NULL code is treated as health (fail closed).
CREATE FUNCTION vault.art9_consent_required(p_requirement_code text) RETURNS boolean
  LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp AS $$
  SELECT p_requirement_code IS NULL OR (vault.is_art9_special_category(p_requirement_code, NULL)
    AND pg_catalog.string_to_array(p_requirement_code, '_') && ARRAY['MEDICAL', 'HEALTH', 'VACCINATION', 'VACCINE', 'HIV', 'TB', 'TUBERCULOSIS', 'DISABILITY']::text[]) $$;
REVOKE ALL ON FUNCTION vault.art9_consent_required(text) FROM PUBLIC;

-- 2. ------------------------------------------------------------------------------------------------------------------------------
DROP FUNCTION vault.api_override_document(uuid, char, uuid, text);

CREATE FUNCTION vault.api_override_document(p_admin_id uuid, p_challenge_sha char(64), p_document_id uuid, p_decision text, p_reason text) RETURNS text
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_role text; v_sha text; v_status text; v_clean text; v_applicant uuid; v_code text; v_class text; v_granted boolean; v_has_consent boolean;
BEGIN
  v_role := ops.assert_step_up_in_tx(p_admin_id, p_challenge_sha, 'DOC_OVERRIDE');
  IF p_decision IS NULL OR p_decision NOT IN ('APPROVE', 'REJECT') THEN
    RAISE EXCEPTION 'OVERRIDE_DECISION_INVALID' USING ERRCODE = '22023'; END IF;
  -- the hash the admin SIGNED (kernel canonicalJson of {decision, document_id, reason}: keys in code-point order, strings as JSON), recomputed from the arguments of THIS call
  v_sha := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.format('{"decision":%s,"document_id":%s,"reason":%s}',
             pg_catalog.to_json(p_decision)::text, pg_catalog.to_json(p_document_id::text)::text, pg_catalog.to_json(p_reason)::text), 'UTF8')), 'hex');
  IF p_reason IS NULL OR NOT EXISTS (SELECT 1 FROM ops.admin_webauthn_challenge c WHERE c.challenge_sha256 = p_challenge_sha AND c.payload_sha256 = v_sha) THEN
    RAISE EXCEPTION 'OVERRIDE_PAYLOAD_MISMATCH' USING ERRCODE = '42501'; END IF;
  SELECT d.validation_status, d.clean_blob, d.applicant_id, g.requirement_code, d.report_json ->> 'doc_class'
    INTO v_status, v_clean, v_applicant, v_code, v_class
    FROM vault.document d JOIN apps.slot_group g ON g.id = d.slot_group_id WHERE d.id = p_document_id FOR UPDATE OF d;
  IF NOT FOUND THEN RAISE EXCEPTION 'DOCUMENT_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  IF vault.is_art9_special_category(v_code, v_class) THEN
    IF v_role NOT IN ('OPS_MANAGER', 'SUPER_ADMIN') THEN RAISE EXCEPTION 'ART9_ROLE_FORBIDDEN' USING ERRCODE = '42501'; END IF;
    IF NOT EXISTS (SELECT 1 FROM ops.break_glass_grant g
                    WHERE g.admin_user_id = p_admin_id AND g.target_kind = 'DOCUMENT' AND g.document_id = p_document_id
                      AND g.revoked_at IS NULL AND g.expires_at > pg_catalog.now()) THEN
      RAISE EXCEPTION 'ART9_BREAK_GLASS_REQUIRED' USING ERRCODE = '42501'; END IF;
    IF p_decision = 'APPROVE' THEN
      SELECT c.granted INTO v_granted FROM identity.consent_record c
       WHERE c.consent_kind = 'ART9_HEALTH_UPLOAD' AND c.document_id = p_document_id ORDER BY c.created_at DESC, c.id DESC LIMIT 1;
      v_has_consent := FOUND;
      IF ((v_has_consent OR vault.art9_consent_required(v_code)) AND v_granted IS DISTINCT FROM true)
         OR EXISTS (SELECT 1 FROM identity.applicant a WHERE a.id = v_applicant AND a.deletion_requested_at IS NOT NULL)
         OR (v_clean IS NOT NULL AND EXISTS (SELECT 1 FROM vault.blob_erasure_queue q WHERE q.bucket = 'clean-vault' AND q.object_key = v_clean)) THEN
        RAISE EXCEPTION 'ART9_CONSENT_NOT_ACTIVE' USING ERRCODE = '42501'; END IF;
    END IF;
  END IF;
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
REVOKE ALL ON FUNCTION vault.api_override_document(uuid, char, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vault.api_override_document(uuid, char, uuid, text, text) TO ops_api;

-- 4a. -----------------------------------------------------------------------------------------------------------------------------
-- the append-only memory of an erasure: WHAT kind of subject and WHICH id, and when. Nothing else is stored (no name, no e-mail, no document facts). Rows go only through the purge definer below.
CREATE TABLE compliance.erasure_ledger (
  kind       text        NOT NULL CHECK (kind IN ('ACCOUNT', 'ART9_DOCUMENT')),
  subject_id uuid        NOT NULL,
  erased_at  timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (kind, subject_id)
);
CREATE FUNCTION compliance.guard_erasure_ledger() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' AND pg_catalog.current_setting('prometheus.erasure_ledger_purge', true) = 'on' THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'ERASURE_LEDGER_APPEND_ONLY' USING ERRCODE = '42501';
END $$;
CREATE TRIGGER trg_erasure_ledger_row BEFORE UPDATE OR DELETE ON compliance.erasure_ledger FOR EACH ROW EXECUTE FUNCTION compliance.guard_erasure_ledger();
CREATE TRIGGER trg_erasure_ledger_truncate BEFORE TRUNCATE ON compliance.erasure_ledger FOR EACH STATEMENT EXECUTE FUNCTION compliance.guard_erasure_ledger();
REVOKE ALL ON FUNCTION compliance.guard_erasure_ledger() FROM PUBLIC;
REVOKE ALL ON TABLE compliance.erasure_ledger FROM PUBLIC;

-- Rows older than the backup retention plus five days can no longer be needed by a restore. The caller names the retention (a deployment fact, not a database one); the answer is the number of rows purged.
CREATE FUNCTION compliance.purge_erasure_ledger(p_backup_retention_days integer) RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_n integer;
BEGIN
  IF p_backup_retention_days IS NULL OR p_backup_retention_days < 1 OR p_backup_retention_days > 3650 THEN
    RAISE EXCEPTION 'ERASURE_LEDGER_RETENTION_INVALID' USING ERRCODE = '22023'; END IF;
  PERFORM pg_catalog.set_config('prometheus.erasure_ledger_purge', 'on', true);
  DELETE FROM compliance.erasure_ledger WHERE erased_at < pg_catalog.now() - pg_catalog.make_interval(days => p_backup_retention_days + 5);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  PERFORM pg_catalog.set_config('prometheus.erasure_ledger_purge', 'off', true);
  RETURN v_n;
END $$;
REVOKE ALL ON FUNCTION compliance.purge_erasure_ledger(integer) FROM PUBLIC;

-- 4b. the account-deletion definer writes the ledger in the statement that deletes the row (0004 body; only the INSERT is new)
CREATE OR REPLACE FUNCTION identity.delete_account_cascade(p_applicant_id uuid) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, identity, pg_temp AS $$
DECLARE
  v_deleted integer;
BEGIN
  INSERT INTO identity.privileged_op_guard (op, target_id) VALUES ('DELETE_ACCOUNT', p_applicant_id);
  DELETE FROM identity.applicant WHERE id = p_applicant_id;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  DELETE FROM identity.privileged_op_guard WHERE op = 'DELETE_ACCOUNT' AND target_id = p_applicant_id;
  IF v_deleted > 0 THEN
    INSERT INTO compliance.erasure_ledger (kind, subject_id) VALUES ('ACCOUNT', p_applicant_id) ON CONFLICT DO NOTHING;
  END IF;
  RETURN v_deleted > 0;
END $$;

-- 3. ------------------------------------------------------------------------------------------------------------------------------
-- Everything the withdrawal erases, in the order the lifecycle trigger needs: the three deterministic keys are queued FIRST and due now (so the trigger's own 10-minute quarantine entry yields to them
-- through ON CONFLICT DO NOTHING), a sandbox PUT that lands after the drain is removed by the pipeline's `missing` clean-up (TS), and the applicant's archives (which may hold the document) go with their objects.
CREATE FUNCTION vault.withdraw_art9_upload(p_applicant uuid, p_document uuid, p_consent_id uuid) RETURNS timestamptz
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_slot uuid; v_code text; v_out text; v_prev text; v_newest record; v_at timestamptz; v_has boolean;
BEGIN
  SELECT d.slot_group_id, g.requirement_code, d.out_sha256, d.preview_sha256 INTO v_slot, v_code, v_out, v_prev
    FROM vault.document d JOIN apps.slot_group g ON g.id = d.slot_group_id WHERE d.id = p_document AND d.applicant_id = p_applicant FOR UPDATE OF d;
  IF NOT FOUND THEN RAISE EXCEPTION 'DOCUMENT_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  SELECT c.granted, c.copy_key, c.copy_sha256, c.locale, c.created_at INTO v_newest FROM identity.consent_record c
   WHERE c.consent_kind = 'ART9_HEALTH_UPLOAD' AND c.document_id = p_document AND c.applicant_id = p_applicant ORDER BY c.created_at DESC, c.id DESC LIMIT 1;
  v_has := FOUND;
  IF NOT v_has THEN
    -- no consent record: only a document of a health code is withdrawable (it was filed without the consent step, and it is still health data); no consent row is written, because none was ever given
    IF NOT vault.art9_consent_required(v_code) THEN RAISE EXCEPTION 'DOCUMENT_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
    SELECT l.erased_at INTO v_at FROM compliance.erasure_ledger l WHERE l.kind = 'ART9_DOCUMENT' AND l.subject_id = p_document;
    IF FOUND THEN RETURN v_at; END IF;   -- idempotent: already erased
    v_at := pg_catalog.now();
  ELSE
    IF NOT v_newest.granted THEN RETURN v_newest.created_at; END IF;   -- idempotent: already withdrawn
    INSERT INTO identity.consent_record (id, applicant_id, consent_kind, granted, copy_key, copy_sha256, locale, document_id, slot_group_id)
      VALUES (p_consent_id, p_applicant, 'ART9_HEALTH_UPLOAD', false, v_newest.copy_key, v_newest.copy_sha256, v_newest.locale, p_document, v_slot)
      RETURNING created_at INTO v_at;
  END IF;
  INSERT INTO vault.blob_erasure_queue (bucket, object_key, not_before)
    VALUES ('quarantine', 'doc/' || p_document::text || '/q', pg_catalog.now()), ('clean-vault', 'doc/' || p_document::text || '/c', pg_catalog.now()),
           ('clean-vault', 'doc/' || p_document::text || '/p', pg_catalog.now())
    ON CONFLICT (bucket, object_key) DO UPDATE SET not_before = EXCLUDED.not_before, attempts = 0;
  UPDATE vault.document
     SET validation_status = 'REJECTED', quarantine_blob = NULL, clean_blob = NULL, preview_blob = NULL, extracted_text = NULL, expires_on = NULL, icao_mrz_hmac = NULL,
         sha256 = NULL, out_sha256 = NULL, preview_sha256 = NULL,
         report_json = '{"reason_codes":["CONSENT_WITHDRAWN"]}'::jsonb, updated_at = pg_catalog.now()
   WHERE id = p_document;
  -- the content hashes of the sanitised object and its preview go with the document, and so do their CDR rows unless another document still holds the same hash (the delete trigger only handles DELETE)
  DELETE FROM vault.cdr_output c WHERE c.out_sha256 = v_out AND NOT EXISTS (SELECT 1 FROM vault.document d WHERE d.out_sha256 = v_out);
  DELETE FROM vault.cdr_preview c WHERE c.preview_sha256 = v_prev AND NOT EXISTS (SELECT 1 FROM vault.document d WHERE d.preview_sha256 = v_prev);
  DELETE FROM vault.handover_export WHERE applicant_id = p_applicant;
  UPDATE ops.break_glass_grant SET revoked_at = pg_catalog.now()
   WHERE document_id = p_document AND revoked_at IS NULL AND expires_at > pg_catalog.now();
  INSERT INTO compliance.erasure_ledger (kind, subject_id) VALUES ('ART9_DOCUMENT', p_document) ON CONFLICT DO NOTHING;
  RETURN v_at;
END $$;
REVOKE ALL ON FUNCTION vault.withdraw_art9_upload(uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vault.withdraw_art9_upload(uuid, uuid, uuid) TO app_core;

-- 5. ------------------------------------------------------------------------------------------------------------------------------
-- Deleting a document also queues its quarantine key (10 minutes) even when the row no longer references it: the drain of that key purges the durable validation records of the document (ENG-T8 P8a, N-1)
CREATE OR REPLACE FUNCTION vault.document_blob_lifecycle() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, vault, pg_temp AS $$
DECLARE nq text; nc text; np text;
BEGIN
  IF TG_OP = 'UPDATE' THEN nq := NEW.quarantine_blob; nc := NEW.clean_blob; np := NEW.preview_blob; END IF;
  INSERT INTO vault.blob_erasure_queue (bucket, object_key, not_before)
  SELECT b.bucket, b.k, CASE WHEN b.bucket = 'quarantine' THEN now() + interval '10 minutes' ELSE now() END
    FROM (VALUES ('quarantine', OLD.quarantine_blob, nq), ('clean-vault', OLD.clean_blob, nc),
                 ('clean-vault', OLD.preview_blob, np)) AS b(bucket, k, nk)
   WHERE b.k IS NOT NULL AND b.k IS DISTINCT FROM b.nk
  ON CONFLICT (bucket, object_key) DO NOTHING;
  IF TG_OP = 'DELETE' THEN  -- H11: hash rows die with the last document that references them
    INSERT INTO vault.blob_erasure_queue (bucket, object_key, not_before)
      VALUES ('quarantine', 'doc/' || OLD.id::text || '/q', now() + interval '10 minutes')
    ON CONFLICT (bucket, object_key) DO UPDATE SET not_before = EXCLUDED.not_before;
    DELETE FROM vault.cdr_output c WHERE c.out_sha256 = OLD.out_sha256
       AND NOT EXISTS (SELECT 1 FROM vault.document d WHERE d.out_sha256 = OLD.out_sha256);
    DELETE FROM vault.cdr_preview c WHERE c.preview_sha256 = OLD.preview_sha256
       AND NOT EXISTS (SELECT 1 FROM vault.document d WHERE d.preview_sha256 = OLD.preview_sha256);
  END IF;
  RETURN NULL;
END $$;

RESET ROLE;

-- migrate:down
-- refused (scripts/db-rollback-preflights.mjs, 0035) outside a scratch database while a withdrawal or an erasure-ledger row exists: both are history this migration owns
SET LOCAL ROLE migrator;

DROP FUNCTION vault.withdraw_art9_upload(uuid, uuid, uuid);

CREATE OR REPLACE FUNCTION vault.document_blob_lifecycle() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, vault, pg_temp AS $$
DECLARE nq text; nc text; np text;
BEGIN
  IF TG_OP = 'UPDATE' THEN nq := NEW.quarantine_blob; nc := NEW.clean_blob; np := NEW.preview_blob; END IF;
  INSERT INTO vault.blob_erasure_queue (bucket, object_key, not_before)
  SELECT b.bucket, b.k, CASE WHEN b.bucket = 'quarantine' THEN now() + interval '10 minutes' ELSE now() END
    FROM (VALUES ('quarantine', OLD.quarantine_blob, nq), ('clean-vault', OLD.clean_blob, nc),
                 ('clean-vault', OLD.preview_blob, np)) AS b(bucket, k, nk)
   WHERE b.k IS NOT NULL AND b.k IS DISTINCT FROM b.nk
  ON CONFLICT (bucket, object_key) DO NOTHING;
  IF TG_OP = 'DELETE' THEN  -- H11: hash rows die with the last document that references them
    DELETE FROM vault.cdr_output c WHERE c.out_sha256 = OLD.out_sha256
       AND NOT EXISTS (SELECT 1 FROM vault.document d WHERE d.out_sha256 = OLD.out_sha256);
    DELETE FROM vault.cdr_preview c WHERE c.preview_sha256 = OLD.preview_sha256
       AND NOT EXISTS (SELECT 1 FROM vault.document d WHERE d.preview_sha256 = OLD.preview_sha256);
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION identity.delete_account_cascade(p_applicant_id uuid) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, identity, pg_temp AS $$
DECLARE
  v_deleted integer;
BEGIN
  INSERT INTO identity.privileged_op_guard (op, target_id) VALUES ('DELETE_ACCOUNT', p_applicant_id);
  DELETE FROM identity.applicant WHERE id = p_applicant_id;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  DELETE FROM identity.privileged_op_guard WHERE op = 'DELETE_ACCOUNT' AND target_id = p_applicant_id;
  RETURN v_deleted > 0;
END $$;

DROP FUNCTION compliance.purge_erasure_ledger(integer);
DROP TRIGGER trg_erasure_ledger_truncate ON compliance.erasure_ledger;
DROP TRIGGER trg_erasure_ledger_row ON compliance.erasure_ledger;
DROP TABLE compliance.erasure_ledger;
DROP FUNCTION compliance.guard_erasure_ledger();

DROP FUNCTION vault.api_override_document(uuid, char, uuid, text, text);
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

DROP FUNCTION vault.art9_consent_required(text);
DROP FUNCTION vault.is_art9_special_category(text, text);
RESET ROLE;
