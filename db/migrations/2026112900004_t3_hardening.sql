-- migrate:up
-- T3 review cycle 1 hardening (coordinator rulings V1, M4 = HIGH-1 + MEDIUM-1, C1). Strictly additive to 0003,
-- which stays byte-identical to ENG-T3 §2.

-- HIGH-1: pin search_path on EVERY app function (invoker and definer). pg_catalog comes first, so no schema the
-- caller can write to (app_core owns dbos_core) can shadow an operator, cast or function inside the trigger
-- bodies, whatever search_path the session sets.
ALTER FUNCTION identity.eu27()                               SET search_path = pg_catalog, identity, pg_temp;
ALTER FUNCTION identity.assert_applicant_profile_completed() SET search_path = pg_catalog, identity, pg_temp;
ALTER FUNCTION intake.enforce_uz_no_audio()                  SET search_path = pg_catalog, intake, identity, pg_temp;
ALTER FUNCTION identity.forbid_consent_mutation()            SET search_path = pg_catalog, identity, pg_temp;
ALTER FUNCTION identity.delete_account_cascade(uuid)         SET search_path = pg_catalog, identity, pg_temp;
ALTER FUNCTION identity.ops_correct_applicant_profile(uuid, date, char(2), char(2), timestamptz, char(64))
                                                             SET search_path = pg_catalog, identity, pg_temp;
ALTER FUNCTION wiki.assert_deep_verified_citations()         SET search_path = pg_catalog, wiki, pg_temp;
ALTER FUNCTION wiki.forbid_revision_mutation()               SET search_path = pg_catalog, wiki, pg_temp;

-- MEDIUM-1: the bound minor-notice COPY-U1 hash is immutable after completion too (only ops correction may change it).
CREATE OR REPLACE FUNCTION identity.applicant_completion_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, identity, pg_temp AS $$
BEGIN
  IF OLD.identity_anchor_hmac <> NEW.identity_anchor_hmac THEN
    RAISE EXCEPTION 'IDENTITY_ANCHOR_IMMUTABLE' USING ERRCODE = '23514';
  END IF;
  IF OLD.profile_completed_at IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM identity.privileged_op_guard WHERE op = 'OPS_CORRECTION' AND target_id = NEW.id) THEN
    IF NEW.dob IS DISTINCT FROM OLD.dob
       OR NEW.citizenship_country IS DISTINCT FROM OLD.citizenship_country
       OR NEW.residence_country IS DISTINCT FROM OLD.residence_country
       OR NEW.profile_completed_at IS DISTINCT FROM OLD.profile_completed_at
       OR NEW.minor_notice_ack_at IS DISTINCT FROM OLD.minor_notice_ack_at
       OR NEW.minor_notice_copy_sha256 IS DISTINCT FROM OLD.minor_notice_copy_sha256 THEN
      RAISE EXCEPTION 'COMPLETED_PROFILE_FIELDS_IMMUTABLE' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;

-- MEDIUM-1: identity corrections are an ops-only capability (NOLOGIN role; never app_core).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ops_admin') THEN CREATE ROLE ops_admin NOLOGIN; END IF;
END $$;
REVOKE ALL ON FUNCTION identity.ops_correct_applicant_profile(uuid, date, char(2), char(2), timestamptz, char(64))
  FROM app_core, PUBLIC;
GRANT EXECUTE ON FUNCTION identity.ops_correct_applicant_profile(uuid, date, char(2), char(2), timestamptz, char(64))
  TO ops_admin;

-- V1: a voice call is reserved at slot acquisition (calls_used + worst-case seconds), so the reservation must be
-- reconcilable or refundable from the slot alone.
ALTER TABLE intake.voice_slot
  ADD COLUMN call_kind text CHECK (call_kind IN ('FREE','RETRY','BONUS')),
  ADD COLUMN reserved_seconds integer CHECK (reserved_seconds BETWEEN 0 AND 480),
  ADD COLUMN reconciled_at timestamptz;

-- C1: server-side chat turn index (hard cap 40 turns per session).
ALTER TABLE intake.intake_session
  ADD COLUMN chat_turns smallint NOT NULL DEFAULT 0 CHECK (chat_turns BETWEEN 0 AND 40);

-- migrate:down
ALTER TABLE intake.intake_session DROP COLUMN IF EXISTS chat_turns;
ALTER TABLE intake.voice_slot DROP COLUMN IF EXISTS reconciled_at, DROP COLUMN IF EXISTS reserved_seconds,
  DROP COLUMN IF EXISTS call_kind;
REVOKE ALL ON FUNCTION identity.ops_correct_applicant_profile(uuid, date, char(2), char(2), timestamptz, char(64))
  FROM ops_admin;
GRANT EXECUTE ON FUNCTION identity.ops_correct_applicant_profile(uuid, date, char(2), char(2), timestamptz, char(64))
  TO app_core;
CREATE OR REPLACE FUNCTION identity.applicant_completion_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = identity, pg_temp AS $$
BEGIN
  IF OLD.identity_anchor_hmac <> NEW.identity_anchor_hmac THEN
    RAISE EXCEPTION 'IDENTITY_ANCHOR_IMMUTABLE' USING ERRCODE = '23514';
  END IF;
  IF OLD.profile_completed_at IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM identity.privileged_op_guard WHERE op = 'OPS_CORRECTION' AND target_id = NEW.id) THEN
    IF NEW.dob IS DISTINCT FROM OLD.dob
       OR NEW.citizenship_country IS DISTINCT FROM OLD.citizenship_country
       OR NEW.residence_country IS DISTINCT FROM OLD.residence_country
       OR NEW.profile_completed_at IS DISTINCT FROM OLD.profile_completed_at
       OR NEW.minor_notice_ack_at IS DISTINCT FROM OLD.minor_notice_ack_at THEN
      RAISE EXCEPTION 'COMPLETED_PROFILE_FIELDS_IMMUTABLE' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
ALTER FUNCTION wiki.forbid_revision_mutation()               RESET search_path;
ALTER FUNCTION wiki.assert_deep_verified_citations()         RESET search_path;
ALTER FUNCTION identity.ops_correct_applicant_profile(uuid, date, char(2), char(2), timestamptz, char(64))
                                                             SET search_path = identity, pg_temp;
ALTER FUNCTION identity.delete_account_cascade(uuid)         SET search_path = identity, pg_temp;
ALTER FUNCTION identity.forbid_consent_mutation()            SET search_path = identity, pg_temp;
ALTER FUNCTION intake.enforce_uz_no_audio()                  RESET search_path;
ALTER FUNCTION identity.assert_applicant_profile_completed() RESET search_path;
ALTER FUNCTION identity.eu27()                               RESET search_path;
