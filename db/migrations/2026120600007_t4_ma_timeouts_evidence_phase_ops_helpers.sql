-- migrate:up
-- T4 M-A additive migration (architect TECH_CONSULT 2026-12-06). 0006 stays byte-identical to ENG-T4 §2.1.

-- 1. Consult item 1 (H-A / M-1): role-level statement_timeout backstop. NO timeout is ever a startup parameter and
--    transaction_timeout is never set on a role, database or server: an already-running timer cannot be shortened by
--    SET LOCAL (PG17 assign_transaction_timeout), so the per-class prelude in packages/db/src/tx.ts owns it.
--    (0006 already sets idle_in_transaction_session_timeout = 15s on app_core.)
ALTER ROLE app_core SET statement_timeout = '10s';

-- 2. Consult item 2 (H-B): evidence_phase marks checkout rows vs. the RECORD_VAT_EVIDENCE post-payment row, which
--    makes the post-payment write exactly-once and fixes the NULL-card-country duplicate / l-7 misread.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM compliance.non_eu_vat_evidence WHERE card_bin_country IS NOT NULL) THEN
    RAISE EXCEPTION 'POST_PAYMENT_ROWS_PREDATE_0007' USING ERRCODE = '55000';
  END IF;
END $$;
ALTER TABLE compliance.non_eu_vat_evidence
  ADD COLUMN evidence_phase text NOT NULL DEFAULT 'CHECKOUT'
    CONSTRAINT chk_vat_evidence_phase CHECK (evidence_phase IN ('CHECKOUT','POST_PAYMENT')),
  ADD CONSTRAINT chk_vat_evidence_post_payment_shape
    CHECK (evidence_phase <> 'POST_PAYMENT' OR order_id IS NOT NULL);
CREATE UNIQUE INDEX uq_vat_evidence_post_payment_order
  ON compliance.non_eu_vat_evidence (order_id) WHERE evidence_phase = 'POST_PAYMENT';

-- 3. Consult item 3 (H-C): two SECURITY DEFINER helpers instead of broad ops_admin grants.
CREATE FUNCTION commerce.ops_lock_applicant_for_obligation(p_obligation_id uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_app uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_locks
                  WHERE locktype = 'advisory' AND pid = pg_catalog.pg_backend_pid()
                    AND classid = 7401 AND objid = 1 AND objsubid = 2 AND granted) THEN
    RAISE EXCEPTION 'L0_NOT_HELD' USING ERRCODE = '55000';
  END IF;
  SELECT o.applicant_id INTO v_app
    FROM commerce.settlement_obligation s JOIN commerce."order" o ON o.id = s.order_id
   WHERE s.id = p_obligation_id;
  IF v_app IS NULL THEN RETURN NULL; END IF;
  PERFORM 1 FROM identity.applicant a WHERE a.id = v_app FOR NO KEY UPDATE;
  RETURN v_app;
END $$;
REVOKE ALL ON FUNCTION commerce.ops_lock_applicant_for_obligation(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commerce.ops_lock_applicant_for_obligation(uuid) TO ops_admin;

CREATE FUNCTION commerce.ops_enqueue_mail(p_source_obligation_id uuid, p_template text)
RETURNS TABLE (obligation_id uuid, inserted boolean) LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_src commerce.settlement_obligation%ROWTYPE;
  v_key text;
  v_id  uuid;
BEGIN
  IF p_template IS NULL OR p_template NOT IN ('manual', 'failed-refund') THEN
    RAISE EXCEPTION 'MAIL_TEMPLATE_NOT_ALLOWED' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_src FROM commerce.settlement_obligation WHERE id = p_source_obligation_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'SOURCE_OBLIGATION_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  v_key := 'mail:' || p_template || ':' || p_source_obligation_id::text;
  INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, order_id, payment_intent_id, reason_code, status)
  VALUES (pg_catalog.gen_random_uuid(), v_key, 'SEND_RECEIPT', v_src.order_id, v_src.payment_intent_id,
          CASE p_template WHEN 'manual' THEN 'MANUAL_PAYOUT' ELSE 'FAILED_REFUND' END, 'PENDING')
  ON CONFLICT (dedupe_key) DO NOTHING
  RETURNING id INTO v_id;
  IF v_id IS NOT NULL THEN
    RETURN QUERY SELECT v_id, true;
    RETURN;
  END IF;
  SELECT s.id INTO v_id FROM commerce.settlement_obligation s WHERE s.dedupe_key = v_key;
  RETURN QUERY SELECT v_id, false;
END $$;
REVOKE ALL ON FUNCTION commerce.ops_enqueue_mail(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commerce.ops_enqueue_mail(uuid, text) TO ops_admin;

-- 3b. The CLI schedules CREDIT_EXPIRY for the heads that a repaid FAILED order releases (R-3 / R-4): read-only access
--     to the head view and its ledger (the view is invoker-rights); no write privilege.
GRANT SELECT ON commerce.credit_head, commerce.credit_ledger TO ops_admin;

-- 4. Consult item 4 (H-D): DBOS owns its pool and connects DIRECTLY (never through PgBouncer) as its own LOGIN role
--    with no role-level timeouts. The system schema moves from app_core (which therefore stops owning a schema other
--    code writes to) to dbos_sys; DBOS.migrate (scripts/dbos-migrate.mjs) grants the tables.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dbos_sys') THEN
    CREATE ROLE dbos_sys LOGIN;  -- no password in a migration: dev password via `pnpm db:dev-roles`, prod via the secret store
  END IF;
  EXECUTE pg_catalog.format('GRANT CREATE, CONNECT ON DATABASE %I TO dbos_sys', pg_catalog.current_database());
END $$;
ALTER SCHEMA dbos_core OWNER TO dbos_sys;

-- migrate:down
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM compliance.non_eu_vat_evidence WHERE evidence_phase = 'POST_PAYMENT') THEN
    RAISE EXCEPTION 'MIGRATION_0007_DOWN_UNSAFE_DATA_PRESENT' USING ERRCODE = '23514';
  END IF;
END $$;
ALTER SCHEMA dbos_core OWNER TO app_core;
DROP OWNED BY dbos_sys;
REVOKE SELECT ON commerce.credit_head, commerce.credit_ledger FROM ops_admin;
DROP FUNCTION IF EXISTS commerce.ops_enqueue_mail(uuid, text);
DROP FUNCTION IF EXISTS commerce.ops_lock_applicant_for_obligation(uuid);
DROP INDEX IF EXISTS compliance.uq_vat_evidence_post_payment_order;
ALTER TABLE compliance.non_eu_vat_evidence
  DROP CONSTRAINT IF EXISTS chk_vat_evidence_post_payment_shape,
  DROP COLUMN IF EXISTS evidence_phase;
ALTER ROLE app_core RESET statement_timeout;
