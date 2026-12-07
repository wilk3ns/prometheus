-- migrate:up
-- ENG-T5 M-C cycle 2 (TECH_CONSULT-15 H-3, product decision 2026-12-07). Additive. When a document is due: only mandatory SUBMISSION-phase
-- items gate READY_TO_SUBMIT; POST_ADMISSION / ON_ARRIVAL items stay on the checklist.
SET LOCAL ROLE migrator;
ALTER TABLE apps.checklist_item
  ADD COLUMN phase text NOT NULL DEFAULT 'SUBMISSION' CONSTRAINT chk_checklist_item_phase CHECK (phase IN ('SUBMISSION','POST_ADMISSION','ON_ARRIVAL'));
RESET ROLE;

-- migrate:down
SET LOCAL ROLE migrator;
ALTER TABLE apps.checklist_item DROP COLUMN IF EXISTS phase;
RESET ROLE;
