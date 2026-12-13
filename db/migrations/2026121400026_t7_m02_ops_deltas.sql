-- migrate:up
-- T7 M-0.2 (ENG-T7 M-0 item 2 and 3; architect T7 plan ADR-S-T7-11 and ruling 5). 0001-0025 are FROZEN. Additive.
--   1  CB-04 paid-flag dual-pass: the curator inbox gets the SYSTEM kind PAID_FLAG_REAUDIT (source CB04_BREAKER, no admin, no step-up: chk_wcr_source binds the kind to the source).
--   2  ops re-resolve: apps.application.resolve_requested_at, the instant an operator re-drove WF-02. The WF-21 restart sweep dates a re-driven application from it, so the new attempt
--      (blueprint_attempt + 1) is STARTED by the sweep (the ops-api holds no durable engine) instead of being escalated straight back to OPS_REVIEW_REQ as a "run that never existed".
--   3  ops.role_permission seeds of the routes M-0.2 adds: EXPERIMENT_WORK (U-4 safe-slot experiments) and CHANNEL_SPEND_WORK (CB-03 daily spend entry). Reads reuse OBS_CORE_READ / REFUND_LEDGER_READ.
SET LOCAL ROLE migrator;

-- 1. ------------------------------------------------------------------------------------------------------------------------------
ALTER TABLE apps.wiki_curator_request DROP CONSTRAINT wiki_curator_request_kind_check;
ALTER TABLE apps.wiki_curator_request ADD CONSTRAINT wiki_curator_request_kind_check CHECK (kind IN
  ('QUARANTINE_URGENT', 'HUMAN_EDIT', 'UNQUARANTINE', 'SCHEMA_DECISION', 'DISPLAY_NAMES_EDIT',
   'ALLOWLIST_UPSERT', 'CRAWL_TARGET_UPSERT', 'CRAWL_RUN_TRIGGER', 'SEASONAL_BUILD_TRIGGER', 'PAID_FLAG_REAUDIT'));
ALTER TABLE apps.wiki_curator_request DROP CONSTRAINT chk_wcr_source;
ALTER TABLE apps.wiki_curator_request ADD CONSTRAINT chk_wcr_source CHECK (
  (source = 'CB04_BREAKER') = (requested_by_admin_id IS NULL)
  AND (source <> 'CB04_BREAKER' OR kind IN ('QUARANTINE_URGENT', 'PAID_FLAG_REAUDIT'))
  AND (kind <> 'PAID_FLAG_REAUDIT' OR source = 'CB04_BREAKER'));

-- 2. ------------------------------------------------------------------------------------------------------------------------------
ALTER TABLE apps.application ADD COLUMN resolve_requested_at timestamptz NULL;

-- 3. ------------------------------------------------------------------------------------------------------------------------------
INSERT INTO ops.role_permission (capability, kind, roles, default_roles, ceiling) VALUES
  ('EXPERIMENT_WORK',    'ROUTE', '{OPS_MANAGER,SUPER_ADMIN}', '{OPS_MANAGER,SUPER_ADMIN}',
     '{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}'),
  ('CHANNEL_SPEND_WORK', 'ROUTE', '{FINANCE_ANALYST,OPS_MANAGER,SUPER_ADMIN}', '{FINANCE_ANALYST,OPS_MANAGER,SUPER_ADMIN}',
     '{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}');
RESET ROLE;

-- migrate:down
SET LOCAL ROLE migrator;
-- 3
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM ops.role_permission_change WHERE capability IN ('EXPERIMENT_WORK', 'CHANNEL_SPEND_WORK')) THEN
    RAISE EXCEPTION '0026_DOWN_BLOCKED_RBAC_HISTORY' USING ERRCODE = '23514'; END IF;
END $$;
DELETE FROM ops.role_permission WHERE capability IN ('EXPERIMENT_WORK', 'CHANNEL_SPEND_WORK');
-- 2
ALTER TABLE apps.application DROP COLUMN resolve_requested_at;
-- 1
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM apps.wiki_curator_request WHERE kind = 'PAID_FLAG_REAUDIT') THEN
    RAISE EXCEPTION '0026_DOWN_BLOCKED_PAID_FLAG_REAUDIT_REQUESTS' USING ERRCODE = '23514'; END IF;
END $$;
ALTER TABLE apps.wiki_curator_request DROP CONSTRAINT chk_wcr_source;
ALTER TABLE apps.wiki_curator_request ADD CONSTRAINT chk_wcr_source CHECK (
  (source = 'CB04_BREAKER') = (requested_by_admin_id IS NULL) AND (source <> 'CB04_BREAKER' OR kind = 'QUARANTINE_URGENT'));
ALTER TABLE apps.wiki_curator_request DROP CONSTRAINT wiki_curator_request_kind_check;
ALTER TABLE apps.wiki_curator_request ADD CONSTRAINT wiki_curator_request_kind_check CHECK (kind IN
  ('QUARANTINE_URGENT', 'HUMAN_EDIT', 'UNQUARANTINE', 'SCHEMA_DECISION', 'DISPLAY_NAMES_EDIT',
   'ALLOWLIST_UPSERT', 'CRAWL_TARGET_UPSERT', 'CRAWL_RUN_TRIGGER', 'SEASONAL_BUILD_TRIGGER'));
RESET ROLE;
