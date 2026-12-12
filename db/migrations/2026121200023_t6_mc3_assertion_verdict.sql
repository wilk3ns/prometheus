-- migrate:up
-- T6 M-C3 part 2: the step-up proof auditor (architect M-C3 scope P2 item 2, R-STEPUP-1). 0001-0022 are FROZEN. Additive only.
--   1  ops.webauthn_assertion_verdict: one append-only row per audited assertion (PASS | FAIL, a closed reason code). The auditor runs in the public core as
--      `app_core`, a different login from the ops-api, and re-verifies every stored `ops.admin_webauthn_assertion` against the stored public key, the relying
--      party and the origin. PostgreSQL cannot verify a signature; this is the detective control that 0021 promised for a compromised ops-api login.
--   2  the auditor's read grants: the stored assertions and the credential columns it needs (never the counter, never any other admin column)
-- ops_api_server INHERITS app_core, so the INSERT privilege alone would let a compromised ops-api pre-write a PASS for a forged assertion and make the auditor
-- skip it. The trigger below refuses an INSERT from any session whose current user holds the `ops_api` role AND from any session whose LOGIN (session_user) is a member of it, so
-- a `SET ROLE app_core` cannot shed the check (db:verify also asserts the ops-api login holds SET FALSE on app_core / ops_api). A superuser login is the operator's, not the ops-api's.
SET LOCAL ROLE migrator;

CREATE TABLE ops.webauthn_assertion_verdict (
  challenge_sha256 char(64)    PRIMARY KEY CHECK (challenge_sha256 ~ '^[0-9a-f]{64}$'),   -- no FK: the evidence outlives its credential and admin rows
  verdict          text        NOT NULL CHECK (verdict IN ('PASS', 'FAIL')),
  reason_code      text        NOT NULL CHECK (reason_code ~ '^[A-Z][A-Z0-9_]{2,63}$'),
  checked_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_awv_reason CHECK ((verdict = 'PASS') = (reason_code = 'SIGNATURE_VALID'))
);
CREATE INDEX ix_awv_fail ON ops.webauthn_assertion_verdict (checked_at DESC) WHERE verdict = 'FAIL';

CREATE FUNCTION ops.guard_assertion_verdict_insert() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF pg_catalog.pg_has_role(current_user, 'ops_api', 'USAGE')
     OR (pg_catalog.pg_has_role(session_user, 'ops_api', 'MEMBER')
         AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = session_user AND r.rolsuper)) THEN
    RAISE EXCEPTION 'VERDICT_WRITER_IS_NOT_AN_AUDITOR' USING ERRCODE = '42501'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_awv_insert_guard BEFORE INSERT ON ops.webauthn_assertion_verdict
  FOR EACH ROW EXECUTE FUNCTION ops.guard_assertion_verdict_insert();
CREATE TRIGGER trg_awv_no_mut BEFORE DELETE OR UPDATE ON ops.webauthn_assertion_verdict
  FOR EACH ROW EXECUTE FUNCTION ops.forbid_audit_mutation();
CREATE TRIGGER trg_awv_no_trunc BEFORE TRUNCATE ON ops.webauthn_assertion_verdict
  FOR EACH STATEMENT EXECUTE FUNCTION ops.forbid_audit_mutation();

REVOKE ALL ON ops.webauthn_assertion_verdict FROM PUBLIC;
REVOKE ALL ON FUNCTION ops.guard_assertion_verdict_insert() FROM PUBLIC;
GRANT SELECT, INSERT ON ops.webauthn_assertion_verdict TO app_core;
GRANT SELECT ON ops.admin_webauthn_assertion TO app_core;
GRANT SELECT (credential_id, admin_user_id, public_key_cose, revoked_at) ON ops.admin_credential TO app_core;
RESET ROLE;

-- migrate:down
SET LOCAL ROLE migrator;
DO $$ BEGIN   -- down guard: a verdict is audit evidence and is never dropped silently
  IF EXISTS (SELECT 1 FROM ops.webauthn_assertion_verdict) THEN RAISE EXCEPTION '0023_DOWN_BLOCKED_ASSERTION_VERDICTS'; END IF;
END $$;
REVOKE SELECT (credential_id, admin_user_id, public_key_cose, revoked_at) ON ops.admin_credential FROM app_core;
REVOKE SELECT ON ops.admin_webauthn_assertion FROM app_core;
DROP TABLE ops.webauthn_assertion_verdict;
DROP FUNCTION ops.guard_assertion_verdict_insert();
RESET ROLE;
