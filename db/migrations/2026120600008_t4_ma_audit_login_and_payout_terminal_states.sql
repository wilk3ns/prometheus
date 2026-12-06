-- migrate:up
-- T4 M-A reviewer cycle 1 (additive; 0006 / 0007 stay byte-identical).

-- 1. Operator attribution that the CLI cannot choose: the database login that wrote the row. `operator_id` stays the
--    operator's claimed name (R-2); `login_role` is `session_user` at INSERT time. ops_admin may no longer name the
--    column at all (column-level INSERT grant), so the default is the only possible value. Rows written before this
--    migration keep NULL (their login was never recorded).
ALTER TABLE commerce.settlement_resolution_audit ADD COLUMN login_role text;
ALTER TABLE commerce.settlement_resolution_audit ALTER COLUMN login_role SET DEFAULT session_user;
REVOKE INSERT ON commerce.settlement_resolution_audit FROM ops_admin;
GRANT INSERT (id, obligation_id, action, operator_id, resolution, external_ref, note_code, ticket_ref,
              payee_verified_same_as_payer, created_at)
  ON commerce.settlement_resolution_audit TO ops_admin;

-- 2. Terminal CAC payout states are DB-enforced (consult-5 b): the only legal moves are PENDING_VEST -> APPROVED,
--    PENDING_VEST -> CLAWED_BACK and APPROVED -> PAID. CLAWED_BACK and PAID never change again, and APPROVED never
--    goes back; a second writer that lost the PENDING_VEST CAS therefore cannot overwrite the first decision.
CREATE FUNCTION commerce.cac_payout_guard_status() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
       (OLD.status = 'PENDING_VEST' AND NEW.status IN ('APPROVED', 'CLAWED_BACK'))
    OR (OLD.status = 'APPROVED' AND NEW.status = 'PAID')) THEN
    RAISE EXCEPTION 'CAC_PAYOUT_TRANSITION_FORBIDDEN: % -> %', OLD.status, NEW.status USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_cac_payout_guard_status BEFORE UPDATE OF status ON commerce.cac_payout
  FOR EACH ROW EXECUTE FUNCTION commerce.cac_payout_guard_status();

-- migrate:down
DROP TRIGGER IF EXISTS trg_cac_payout_guard_status ON commerce.cac_payout;
DROP FUNCTION IF EXISTS commerce.cac_payout_guard_status();
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM commerce.settlement_resolution_audit WHERE login_role IS NOT NULL) THEN
    RAISE EXCEPTION 'MIGRATION_0008_DOWN_UNSAFE_DATA_PRESENT' USING ERRCODE = '23514';
  END IF;
END $$;
REVOKE INSERT (id, obligation_id, action, operator_id, resolution, external_ref, note_code, ticket_ref,
               payee_verified_same_as_payer, created_at)
  ON commerce.settlement_resolution_audit FROM ops_admin;
GRANT INSERT ON commerce.settlement_resolution_audit TO ops_admin;
ALTER TABLE commerce.settlement_resolution_audit DROP COLUMN login_role;
