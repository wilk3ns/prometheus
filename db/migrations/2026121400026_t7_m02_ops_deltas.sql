-- migrate:up
-- T7 M-0.2 (ENG-T7 M-0 item 2 and 3; architect T7 plan ADR-S-T7-11 and ruling 5). 0001-0025 are FROZEN. Additive.
--   1  CB-04 paid-flag dual-pass: the curator inbox gets the SYSTEM kind PAID_FLAG_REAUDIT (source CB04_BREAKER, no admin, no step-up: chk_wcr_source binds the kind to the source).
--   2  ops re-resolve: apps.application.resolve_requested_at, the instant an operator re-drove WF-02. The WF-21 restart sweep dates a re-driven application from it, so the new attempt
--      (blueprint_attempt + 1) is STARTED by the sweep (the ops-api holds no durable engine) instead of being escalated straight back to OPS_REVIEW_REQ as a "run that never existed".
--   4  PATCH /api/v1/feedback/:id (docs/11 section 4.2): the ENRICHMENT of the student's own answer (reason chips, a note) for 15 minutes after it was given. The answer itself (its sentiment) never changes, a second POST
--      still returns the first, and a comment a moderator removed ('[REMOVED]') is never restored. app_core gets EXECUTE on one definer, not UPDATE on the table (the grant stays INSERT-only: an answer is not editable in place).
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

-- 4. ------------------------------------------------------------------------------------------------------------------------------
-- Returns the outcome as text (the caller maps it to a status; a definer never raises on the user's ordinary mistakes): UPDATED | NOT_FOUND | WINDOW_CLOSED | COMMENT_LOCKED.
-- NOT_FOUND is the same for "not yours" and "not there" (docs/11 AT-05.7: uniform 404).
CREATE FUNCTION fb.fn_enrich_feedback(p_applicant_id uuid, p_event_id uuid, p_set_reasons boolean, p_reason_codes text[], p_set_comment boolean, p_comment varchar)
  RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_created timestamptz;
  v_comment varchar;
BEGIN
  -- ops_api_server INHERITS app_core and so this EXECUTE (R1 MEDIUM): only the core serves a student's own answer. The login (session_user) is checked because a definer's current_user is its owner;
  -- a superuser login is the operator's, not the ops-api's (the same pattern as the 0023 verdict guard).
  IF pg_catalog.pg_has_role(session_user, 'ops_api', 'MEMBER')
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = session_user AND r.rolsuper) THEN
    RAISE EXCEPTION 'FEEDBACK_ENRICH_NOT_FOR_OPS_API' USING ERRCODE = '42501'; END IF;
  SELECT e.created_at, e.comment_redacted INTO v_created, v_comment
    FROM fb.ai_feedback_event e
   WHERE e.id = p_event_id AND e.applicant_id = p_applicant_id AND e.respondent_role = 'APPLICANT'
     FOR UPDATE;
  IF NOT FOUND THEN RETURN 'NOT_FOUND'; END IF;
  IF v_created < pg_catalog.now() - INTERVAL '15 minutes' THEN RETURN 'WINDOW_CLOSED'; END IF;
  IF p_set_comment AND v_comment = '[REMOVED]' THEN RETURN 'COMMENT_LOCKED'; END IF;
  UPDATE fb.ai_feedback_event
     SET reason_codes     = CASE WHEN p_set_reasons THEN p_reason_codes ELSE reason_codes END,
         comment_redacted = CASE WHEN p_set_comment THEN p_comment ELSE comment_redacted END
   WHERE id = p_event_id;
  RETURN 'UPDATED';
END $$;
REVOKE ALL ON FUNCTION fb.fn_enrich_feedback(uuid, uuid, boolean, text[], boolean, varchar) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fb.fn_enrich_feedback(uuid, uuid, boolean, text[], boolean, varchar) TO app_core;
RESET ROLE;

-- migrate:down
SET LOCAL ROLE migrator;
-- 4
DROP FUNCTION fb.fn_enrich_feedback(uuid, uuid, boolean, text[], boolean, varchar);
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
