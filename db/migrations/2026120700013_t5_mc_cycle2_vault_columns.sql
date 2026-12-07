-- migrate:up
-- ENG-T5 M-C cycle 2 (TECH_CONSULT-14 HIGH-1 / HIGH-2 / HIGH-3). Migrations 0001-0012 are frozen; this one only adds.
--
--  * icao_mrz_hmac     HIGH-1: WF-04 may not carry the passport zone through a durable step output (dbos_core survives U-2). The HMAC of
--                      (issuer, document number, dob) is computed inside the step that read the zone and parked here; the referral step
--                      reads it by document id. It cascades with the document and is nulled unless the passport is VALIDATED.
--  * sandbox_failures  HIGH-3 / reviewer M-3: how often the sandbox died or timed out while it held THIS document. Two means a hard
--                      reject (PROCESSING_FAILED), not an endless retry of a poison document.
--  * inflight_key / released_at  HIGH-2 / reviewer L-6: the essay-review attempt marker doubles as the in-flight claim of
--                      (document, draft hash), so two concurrent identical POSTs make ONE model call. released_at ends the claim;
--                      a crashed attempt expires by age (the service ignores a claim older than two minutes).
--  * uq_essay_review_doc_draft  one successful review per (document, draft): the second concurrent saver cannot persist a duplicate.
--  * idx_vault_document_pending the open-upload count and the unconfirmed-upload sweep (reviewer M-4).
SET LOCAL ROLE migrator;

ALTER TABLE vault.document
  ADD COLUMN icao_mrz_hmac    char(64) CONSTRAINT chk_document_icao_mrz_hmac CHECK (icao_mrz_hmac IS NULL OR icao_mrz_hmac ~ '^[0-9a-f]{64}$'),
  ADD COLUMN sandbox_failures smallint NOT NULL DEFAULT 0 CONSTRAINT chk_document_sandbox_failures CHECK (sandbox_failures >= 0);

CREATE INDEX idx_vault_document_unconfirmed ON vault.document (created_at) WHERE validation_status = 'PENDING' AND sha256 IS NULL;
CREATE INDEX idx_vault_document_stuck       ON vault.document (updated_at) WHERE validation_status = 'VALIDATING';

ALTER TABLE vault.metered_call
  ADD COLUMN inflight_key text,
  ADD COLUMN released_at  timestamptz;
CREATE INDEX idx_metered_call_inflight ON vault.metered_call (inflight_key) WHERE inflight_key IS NOT NULL;
GRANT UPDATE (released_at) ON vault.metered_call TO app_core;

ALTER TABLE vault.essay_review
  ADD CONSTRAINT uq_essay_review_doc_draft UNIQUE (document_id, draft_sha256);

RESET ROLE;

-- migrate:down
SET LOCAL ROLE migrator;

ALTER TABLE vault.essay_review DROP CONSTRAINT IF EXISTS uq_essay_review_doc_draft;

REVOKE UPDATE (released_at) ON vault.metered_call FROM app_core;
DROP INDEX IF EXISTS vault.idx_metered_call_inflight;
ALTER TABLE vault.metered_call
  DROP COLUMN IF EXISTS released_at,
  DROP COLUMN IF EXISTS inflight_key;

DROP INDEX IF EXISTS vault.idx_vault_document_stuck;
DROP INDEX IF EXISTS vault.idx_vault_document_unconfirmed;
ALTER TABLE vault.document
  DROP COLUMN IF EXISTS sandbox_failures,
  DROP COLUMN IF EXISTS icao_mrz_hmac;

RESET ROLE;
