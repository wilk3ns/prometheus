-- migrate:up
-- T7 M-Q (vanta R4c/MB4 CONTRACT_GAP 3): the Art. 9 GDPR consent for a health document is evidence the SERVER keeps. 0001-0029 are FROZEN. Additive except where named.
--   identity.consent_record (append-only: who = applicant_id, when = created_at, the text hash and locale it bound) gains the kind ART9_HEALTH_UPLOAD and the two columns that say WHICH upload the consent was given for
--   (document_id, slot_group_id). No foreign key on either: the evidence outlives the file (a withdrawal by deleting the file never erases the record that the consent was once given).
SET LOCAL ROLE migrator;

ALTER TABLE identity.consent_record DROP CONSTRAINT consent_record_consent_kind_check;
ALTER TABLE identity.consent_record ADD CONSTRAINT consent_record_consent_kind_check
  CHECK (consent_kind = ANY (ARRAY['TERMS_PRIVACY'::text, 'NON_EU_CONFIRM'::text, 'MINOR_NOTICE'::text, 'AI_VOICE_DISCLOSURE'::text, 'AI_CHAT_DISCLOSURE'::text, 'VOICE_QA_AUDIO_30D'::text, 'MARKETING_TELEGRAM'::text, 'MARKETING_WHATSAPP'::text, 'MARKETING_EMAIL'::text, 'ART9_HEALTH_UPLOAD'::text]));
ALTER TABLE identity.consent_record ADD COLUMN document_id uuid;
ALTER TABLE identity.consent_record ADD COLUMN slot_group_id uuid;
-- a document consent names its upload; no other kind does
ALTER TABLE identity.consent_record ADD CONSTRAINT chk_consent_upload_subject
  CHECK ((consent_kind = 'ART9_HEALTH_UPLOAD') = (document_id IS NOT NULL AND slot_group_id IS NOT NULL) AND (consent_kind = 'ART9_HEALTH_UPLOAD' OR (document_id IS NULL AND slot_group_id IS NULL)));

RESET ROLE;

-- migrate:down
SET LOCAL ROLE migrator;
-- refused while a health-upload consent exists: the record would be destroyed with its column; scripts/db-rollback-preflights.mjs refuses the same state first
DO $guard$
BEGIN
  IF EXISTS (SELECT 1 FROM identity.consent_record WHERE consent_kind = 'ART9_HEALTH_UPLOAD') THEN
    RAISE EXCEPTION '0030_DOWN_BLOCKED_ART9_CONSENT_EVIDENCE: Art. 9 health-upload consent evidence exists' USING ERRCODE = '55000'; END IF;
END $guard$;
ALTER TABLE identity.consent_record DROP CONSTRAINT chk_consent_upload_subject;
ALTER TABLE identity.consent_record DROP COLUMN slot_group_id;
ALTER TABLE identity.consent_record DROP COLUMN document_id;
ALTER TABLE identity.consent_record DROP CONSTRAINT consent_record_consent_kind_check;
ALTER TABLE identity.consent_record ADD CONSTRAINT consent_record_consent_kind_check
  CHECK (consent_kind = ANY (ARRAY['TERMS_PRIVACY'::text, 'NON_EU_CONFIRM'::text, 'MINOR_NOTICE'::text, 'AI_VOICE_DISCLOSURE'::text, 'AI_CHAT_DISCLOSURE'::text, 'VOICE_QA_AUDIO_30D'::text, 'MARKETING_TELEGRAM'::text, 'MARKETING_WHATSAPP'::text, 'MARKETING_EMAIL'::text]));
RESET ROLE;
