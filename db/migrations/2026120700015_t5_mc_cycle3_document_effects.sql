-- migrate:up
-- ENG-T5 M-C cycle 3 (TECH_CONSULT-16 MEDIUM-1). Additive. A VALIDATED verdict is persisted BEFORE its effects (checklist link, passport
-- referral reconcile); `effects_done_at` records that they ran, so WF-21 can re-drive a document whose run ended in ERROR between the two.
-- Every already-VALIDATED document is backfilled as done: its effects ran under the older code path.
SET LOCAL ROLE migrator;
ALTER TABLE vault.document ADD COLUMN effects_done_at timestamptz;
UPDATE vault.document SET effects_done_at = updated_at WHERE validation_status = 'VALIDATED';
CREATE INDEX idx_vault_document_effects_pending ON vault.document (updated_at)
  WHERE validation_status = 'VALIDATED' AND effects_done_at IS NULL;
RESET ROLE;

-- migrate:down
SET LOCAL ROLE migrator;
DROP INDEX IF EXISTS vault.idx_vault_document_effects_pending;
ALTER TABLE vault.document DROP COLUMN IF EXISTS effects_done_at;
RESET ROLE;
