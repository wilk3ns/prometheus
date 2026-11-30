-- migrate:up
CREATE SCHEMA IF NOT EXISTS dbos_core AUTHORIZATION app_core;
CREATE SCHEMA IF NOT EXISTS identity;
CREATE SCHEMA IF NOT EXISTS intake;

GRANT USAGE ON SCHEMA identity, intake TO app_core;

-- 0. Official Rate Card Seed (COMM-STUDIO-T2 §3)
INSERT INTO econ.rate_card (provider, model_or_sku, unit, usd_per_unit, valid_from) VALUES
  ('google-gemini', 'gemini-2.5-flash-lite', 'INPUT_1M_TOKENS',  0.100000, '2026-01-01'),
  ('google-gemini', 'gemini-2.5-flash-lite', 'OUTPUT_1M_TOKENS', 0.400000, '2026-01-01'),
  ('google-gemini', 'gemini-2.5-flash',      'INPUT_1M_TOKENS',  0.300000, '2026-01-01'),
  ('google-gemini', 'gemini-2.5-flash',      'OUTPUT_1M_TOKENS', 2.500000, '2026-01-01'),
  ('google-gemini', 'gemini-2.5-pro',        'INPUT_1M_TOKENS',  1.250000, '2026-01-01'),
  ('google-gemini', 'gemini-2.5-pro',        'OUTPUT_1M_TOKENS', 10.000000,'2026-01-01'),
  ('openai-gpt',    'gpt-4.1-mini',          'INPUT_1M_TOKENS',  0.400000, '2026-01-01'),
  ('openai-gpt',    'gpt-4.1-mini',          'OUTPUT_1M_TOKENS', 1.600000, '2026-01-01'),
  ('openai-gpt',    'gpt-4.1',               'INPUT_1M_TOKENS',  2.000000, '2026-01-01'),
  ('openai-gpt',    'gpt-4.1',               'OUTPUT_1M_TOKENS', 8.000000, '2026-01-01'),
  ('openai-gpt',    'text-embedding-3-small','EMBED_1M_TOKENS',  0.020000, '2026-01-01'),
  ('elevenlabs',    'agents-standard',       'VOICE_MINUTE',     0.080000, '2026-01-01')
ON CONFLICT (provider, model_or_sku, unit, valid_from) DO UPDATE
  SET usd_per_unit = EXCLUDED.usd_per_unit;

-- 1. EU-27 Non-Eligibility Helper (GR-LEG-001)
CREATE OR REPLACE FUNCTION identity.eu27() RETURNS char(2)[] LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT ARRAY[
    'AT','BE','BG','HR','CY','CZ','DK','EE','FI','FR','DE','GR','HU','IE',
    'IT','LV','LT','LU','MT','NL','PL','PT','RO','SK','SI','ES','SE'
  ]::char(2)[];
$$;

-- 2. Identity Tables
CREATE TABLE identity.applicant (
  id                      uuid PRIMARY KEY,
  full_name_latin         text,
  personal_email          text NOT NULL UNIQUE,
  email_canonical_hmac    char(64) NOT NULL UNIQUE,
  email_verified_at       timestamptz,
  google_sub              text UNIQUE,
  apple_sub               text UNIQUE,
  identity_anchor_hmac    char(64) NOT NULL UNIQUE, -- HMAC(pepper_anchor, first verified 'g:'|'a:'|'e:') — immutable across linking
  phone_e164              text,                     -- Optional, non-unique, never SMS-verified
  dob                     date,
  citizenship_country     char(2),
  residence_country       char(2),
  profile_completed_at    timestamptz,
  minor_notice_ack_at     timestamptz,
  minor_notice_copy_sha256 char(64),
  preferred_channel       text NOT NULL DEFAULT 'EMAIL' CHECK (preferred_channel IN ('EMAIL','TELEGRAM','WHATSAPP')),
  preferred_language      char(2) NOT NULL DEFAULT 'az' CHECK (preferred_language IN ('az','ru','en')),
  status                  text NOT NULL DEFAULT 'PROFILE_INCOMPLETE' CHECK (status IN (
                            'PROFILE_INCOMPLETE','INTAKE_IN_PROGRESS','PROFILE_READY','ACTIVE_APPLICANT','OFFBOARDED')),
  human_takeover_active   boolean NOT NULL DEFAULT false,
  telegram_chat_id        bigint UNIQUE,
  telegram_link_token_sha256 char(64) UNIQUE,
  telegram_link_expires_at timestamptz,
  attribution_json        jsonb NOT NULL DEFAULT '{}'::jsonb,
  profile_version         integer NOT NULL DEFAULT 1,
  last_login_at           timestamptz,
  created_at              timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_citizenship_not_eu CHECK (citizenship_country IS NULL OR citizenship_country <> ALL (identity.eu27())),
  CONSTRAINT chk_residence_not_eu   CHECK (residence_country   IS NULL OR residence_country   <> ALL (identity.eu27())),
  CONSTRAINT chk_completed_has_fields CHECK (profile_completed_at IS NULL
    OR (dob IS NOT NULL AND citizenship_country IS NOT NULL AND residence_country IS NOT NULL)),
  CONSTRAINT chk_completed_minor_ack CHECK (profile_completed_at IS NULL
    OR dob <= ((profile_completed_at AT TIME ZONE 'UTC')::date - INTERVAL '18 years')
    OR minor_notice_ack_at IS NOT NULL),
  CONSTRAINT chk_minor_ack_copy CHECK (minor_notice_ack_at IS NULL OR minor_notice_copy_sha256 IS NOT NULL),
  CONSTRAINT chk_status_gate CHECK ((status = 'PROFILE_INCOMPLETE') = (profile_completed_at IS NULL))
);

-- S1 Hardening: Zero GUC bypasses! Only SECURITY DEFINER wrappers owned by migrator can populate privileged_op_guard.
CREATE TABLE identity.privileged_op_guard (
  op          text NOT NULL CHECK (op IN ('DELETE_ACCOUNT','OPS_CORRECTION')),
  target_id   uuid NOT NULL,
  PRIMARY KEY (op, target_id)
);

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

CREATE TRIGGER trg_applicant_completion_guard
  BEFORE UPDATE ON identity.applicant
  FOR EACH ROW EXECUTE FUNCTION identity.applicant_completion_guard();

CREATE TABLE identity.email_otp_challenge (
  id                  uuid PRIMARY KEY,
  email_canonical_hmac char(64) NOT NULL,
  email_raw           text NOT NULL,
  preferred_language  char(2) NOT NULL DEFAULT 'az' CHECK (preferred_language IN ('az','ru','en')),
  code_hash           text NOT NULL,             -- scrypt / argon2id hash of 6-digit OTP
  magic_token_sha256  char(64) NOT NULL UNIQUE,  -- SHA-256 of 256-bit CSPRNG magic token
  attempts            smallint NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  ip_hash             char(64) NOT NULL,
  expires_at          timestamptz NOT NULL,
  consumed_at         timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX idx_email_otp_active ON identity.email_otp_challenge (email_canonical_hmac) WHERE consumed_at IS NULL;

CREATE TABLE identity.oidc_nonce (
  nonce_sha256        char(64) PRIMARY KEY,
  provider            text NOT NULL CHECK (provider IN ('GOOGLE','APPLE')),
  expires_at          timestamptz NOT NULL,
  consumed_at         timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE identity.consent_record (
  id                  uuid PRIMARY KEY,
  applicant_id        uuid NOT NULL REFERENCES identity.applicant(id) ON DELETE CASCADE,
  consent_kind        text NOT NULL CHECK (consent_kind IN (
                        'TERMS_PRIVACY','NON_EU_CONFIRM','MINOR_NOTICE','AI_VOICE_DISCLOSURE','AI_CHAT_DISCLOSURE',
                        'VOICE_QA_AUDIO_30D','MARKETING_TELEGRAM','MARKETING_WHATSAPP','MARKETING_EMAIL')),
  granted             boolean NOT NULL,
  copy_key            text NOT NULL,
  copy_sha256         char(64) NOT NULL,
  locale              char(2) NOT NULL CHECK (locale IN ('az','ru','en')),
  created_at          timestamptz NOT NULL DEFAULT now()
);

-- S1 Hardening: Append-only consent history; app_core has NO UPDATE/DELETE grant and zero GUC bypasses exist.
-- Cascade delete succeeds ONLY inside SECURITY DEFINER identity.delete_account_cascade(uuid) via privileged_op_guard.
CREATE OR REPLACE FUNCTION identity.forbid_consent_mutation()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = identity, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE'
     AND EXISTS (SELECT 1 FROM identity.privileged_op_guard WHERE op = 'DELETE_ACCOUNT' AND target_id = OLD.applicant_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'CONSENT_RECORD_APPEND_ONLY' USING ERRCODE = '42501';
END $$;
CREATE TRIGGER trg_consent_append_only
  BEFORE UPDATE OR DELETE ON identity.consent_record
  FOR EACH ROW EXECUTE FUNCTION identity.forbid_consent_mutation();

CREATE OR REPLACE FUNCTION identity.delete_account_cascade(p_applicant_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = identity, pg_temp AS $$
DECLARE
  v_deleted integer;
BEGIN
  INSERT INTO identity.privileged_op_guard (op, target_id) VALUES ('DELETE_ACCOUNT', p_applicant_id);
  DELETE FROM identity.applicant WHERE id = p_applicant_id;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  DELETE FROM identity.privileged_op_guard WHERE op = 'DELETE_ACCOUNT' AND target_id = p_applicant_id;
  RETURN v_deleted > 0;
END $$;

CREATE OR REPLACE FUNCTION identity.ops_correct_applicant_profile(
  p_applicant_id uuid,
  p_dob date,
  p_citizenship char(2),
  p_residence char(2),
  p_minor_ack_at timestamptz,
  p_minor_copy_sha256 char(64)
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = identity, pg_temp AS $$
BEGIN
  INSERT INTO identity.privileged_op_guard (op, target_id) VALUES ('OPS_CORRECTION', p_applicant_id);
  UPDATE identity.applicant
     SET dob = p_dob,
         citizenship_country = p_citizenship,
         residence_country = p_residence,
         minor_notice_ack_at = p_minor_ack_at,
         minor_notice_copy_sha256 = p_minor_copy_sha256,
         profile_version = profile_version + 1
   WHERE id = p_applicant_id;
  DELETE FROM identity.privileged_op_guard WHERE op = 'OPS_CORRECTION' AND target_id = p_applicant_id;
END $$;

CREATE TABLE identity.auth_session (
  id                      uuid PRIMARY KEY,
  applicant_id            uuid NOT NULL REFERENCES identity.applicant(id) ON DELETE CASCADE,
  family_id               uuid NOT NULL,
  refresh_token_sha256    char(64) NOT NULL UNIQUE,
  replaced_by_session_id  uuid REFERENCES identity.auth_session(id) ON DELETE SET NULL,
  ip_hash                 char(64),
  user_agent_summary      varchar(256),
  expires_at              timestamptz NOT NULL,
  revoked_at              timestamptz,
  revoke_reason           text,
  created_at              timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_auth_session_applicant ON identity.auth_session (applicant_id);
CREATE INDEX idx_auth_session_family    ON identity.auth_session (family_id);

CREATE TABLE identity.idempotency_record (
  applicant_id        uuid NOT NULL REFERENCES identity.applicant(id) ON DELETE CASCADE,
  route               text NOT NULL,
  idempotency_key     uuid NOT NULL,
  request_sha256      char(64) NOT NULL,
  response_status     smallint NOT NULL,
  response_body_json  jsonb NOT NULL,
  expires_at          timestamptz NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (applicant_id, route, idempotency_key)
);

-- 3. Intake & Voice Concurrency Tables
CREATE TABLE intake.intake_session (
  id                      uuid PRIMARY KEY,
  applicant_id            uuid NOT NULL REFERENCES identity.applicant(id) ON DELETE CASCADE,
  modality                text NOT NULL CHECK (modality IN ('WEBRTC_VOICE','TEXT_CHAT','HYBRID')),
  language                char(2) NOT NULL CHECK (language IN ('az','ru','en')),
  provider_conversation_id text UNIQUE,
  disclosure_ack_at       timestamptz,
  disclosure_copy_sha256  char(64),
  store_audio             boolean NOT NULL DEFAULT false,
  voice_agent_profile     text NOT NULL DEFAULT 'NO_AUDIO' CHECK (voice_agent_profile IN ('NO_AUDIO','QA_AUDIO_30D')),
  vendor_audio_checked_at timestamptz,
  vendor_audio_present    boolean,
  vendor_deleted_at       timestamptz,
  status                  text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','COMPLETED','ABANDONED')),
  duration_seconds        integer CHECK (duration_seconds >= 0),
  ended_reason            text,
  created_at              timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_voice_requires_disclosure CHECK (modality <> 'WEBRTC_VOICE' OR disclosure_ack_at IS NOT NULL),
  CONSTRAINT chk_audio_profile_sync CHECK (store_audio = (voice_agent_profile = 'QA_AUDIO_30D'))
);

CREATE TABLE intake.voice_quota (
  applicant_id            uuid PRIMARY KEY REFERENCES identity.applicant(id) ON DELETE CASCADE,
  identity_anchor_hmac    char(64) NOT NULL UNIQUE,
  calls_used              smallint NOT NULL DEFAULT 0 CHECK (calls_used >= 0),
  seconds_used            integer NOT NULL DEFAULT 0,
  retry_used              boolean NOT NULL DEFAULT false,
  paid_bonus_available    boolean NOT NULL DEFAULT false,
  abuse_banned_at         timestamptz,
  updated_at              timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_voice_seconds_cap CHECK (seconds_used >= 0 AND seconds_used <= CASE WHEN paid_bonus_available THEN 980 ELSE 495 END)
);

CREATE TABLE intake.voice_slot (
  id                      uuid PRIMARY KEY,
  applicant_id            uuid NOT NULL REFERENCES identity.applicant(id) ON DELETE CASCADE,
  identity_anchor_hmac    char(64) NOT NULL,
  conversation_id         text UNIQUE,
  acquired_at             timestamptz NOT NULL DEFAULT now(),
  expires_at              timestamptz NOT NULL, -- acquired_at + 490 seconds
  released_at             timestamptz,
  release_reason          text CHECK (release_reason IN ('POST_CALL','EXPIRED','MINT_FAILED','OPS'))
);
CREATE UNIQUE INDEX idx_voice_slot_active_applicant ON intake.voice_slot (applicant_id) WHERE released_at IS NULL;
CREATE UNIQUE INDEX idx_voice_slot_active_anchor    ON intake.voice_slot (identity_anchor_hmac) WHERE released_at IS NULL;

CREATE TABLE intake.slot_value (
  applicant_id            uuid NOT NULL REFERENCES identity.applicant(id) ON DELETE CASCADE,
  slot_key                varchar(64) NOT NULL,
  value_json              jsonb NOT NULL,
  source                  text NOT NULL CHECK (source IN ('STT','CHAT','USER_EDITED')),
  session_id              uuid REFERENCES intake.intake_session(id) ON DELETE SET NULL,
  updated_at              timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (applicant_id, slot_key)
);

CREATE TABLE intake.academic_profile (
  applicant_id                uuid PRIMARY KEY REFERENCES identity.applicant(id) ON DELETE CASCADE,
  diploma_country             char(2) NOT NULL,
  diploma_type                varchar(64) NOT NULL CHECK (diploma_type IN (
                                'CIS_11YR_ATTESTAT','BACHELOR_DEGREE','UNI_1YR_COMPLETED','IB','A_LEVEL')),
  years_of_schooling          smallint NOT NULL CHECK (years_of_schooling BETWEEN 9 AND 20),
  diploma_status              text NOT NULL CHECK (diploma_status IN ('ISSUED','IN_PROGRESS')),
  expected_diploma_month      char(7), -- YYYY-MM when IN_PROGRESS
  prior_instruction_language  char(2) NOT NULL CHECK (prior_instruction_language IN ('az','ru','en','tr')),
  prior_emi_pct               smallint NOT NULL DEFAULT 0 CHECK (prior_emi_pct BETWEEN 0 AND 100),
  prior_field_code            varchar(64) NOT NULL,
  gpa_normalized_100          numeric(5,2) NOT NULL CHECK (gpa_normalized_100 BETWEEN 0 AND 100),
  math_grade_100              numeric(5,2) CHECK (math_grade_100 BETWEEN 0 AND 100),
  target_degree               text NOT NULL CHECK (target_degree IN ('BACHELOR','MASTER')),
  target_season               varchar(32) NOT NULL,
  target_fields_json          jsonb NOT NULL DEFAULT '[]'::jsonb,
  preferred_countries_json    jsonb NOT NULL DEFAULT '[]'::jsonb,
  instruction_languages_json  jsonb NOT NULL DEFAULT '["en"]'::jsonb,
  annual_budget_eur           integer NOT NULL CHECK (annual_budget_eur >= 0),
  open_to_scholarships        boolean NOT NULL DEFAULT true,
  household_income_under_25k_eur text NOT NULL DEFAULT 'UNKNOWN' CHECK (household_income_under_25k_eur IN ('YES','NO','UNKNOWN')),
  monthly_living_budget_eur   integer CHECK (monthly_living_budget_eur >= 0),
  exams_json                  jsonb NOT NULL DEFAULT '[]'::jsonb,
  unstructured_preferences_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  profile_version             integer NOT NULL DEFAULT 1,
  completeness_pct            smallint NOT NULL CHECK (completeness_pct BETWEEN 0 AND 100),
  confirmed_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_expected_month_when_in_progress CHECK (diploma_status <> 'IN_PROGRESS' OR expected_diploma_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$')
);

-- 4. Persisted Student Matches
CREATE TABLE matching.eligibility_match (
  id                      uuid PRIMARY KEY,
  applicant_id            uuid NOT NULL REFERENCES identity.applicant(id) ON DELETE CASCADE,
  program_season_spec_id  uuid NOT NULL REFERENCES wiki.program_season_spec(id),
  profile_version         integer NOT NULL,
  fit_tier                text NOT NULL CHECK (fit_tier IN ('ELIGIBLE_NOW','CONDITIONAL','REACH')),
  match_score             smallint NOT NULL CHECK (match_score BETWEEN 0 AND 100),
  l3_boost                smallint NOT NULL DEFAULT 0 CHECK (l3_boost BETWEEN 0 AND 10),
  reasons_json            jsonb NOT NULL DEFAULT '[]'::jsonb,
  action_flags_json       jsonb NOT NULL DEFAULT '[]'::jsonb,
  is_shortlisted          boolean NOT NULL DEFAULT false,
  created_at              timestamptz NOT NULL DEFAULT now(),
  UNIQUE (applicant_id, profile_version, program_season_spec_id)
);
CREATE INDEX idx_eligibility_match_lookup ON matching.eligibility_match (applicant_id, profile_version, fit_tier);

-- 5. Hard SQL Triggers: Profile-Completion Backstop & Uzbekistan NO_AUDIO Enforcement
CREATE OR REPLACE FUNCTION identity.assert_applicant_profile_completed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_completed timestamptz;
BEGIN
  SELECT profile_completed_at INTO v_completed FROM identity.applicant WHERE id = NEW.applicant_id;
  IF v_completed IS NULL THEN
    RAISE EXCEPTION 'PROFILE_INCOMPLETE' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER trg_gate_intake_session BEFORE INSERT ON intake.intake_session
  FOR EACH ROW EXECUTE FUNCTION identity.assert_applicant_profile_completed();
CREATE TRIGGER trg_gate_voice_slot     BEFORE INSERT ON intake.voice_slot
  FOR EACH ROW EXECUTE FUNCTION identity.assert_applicant_profile_completed();
CREATE TRIGGER trg_gate_match          BEFORE INSERT ON matching.eligibility_match
  FOR EACH ROW EXECUTE FUNCTION identity.assert_applicant_profile_completed();

CREATE OR REPLACE FUNCTION intake.enforce_uz_no_audio() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_cit char(2);
  v_res char(2);
BEGIN
  SELECT citizenship_country, residence_country INTO v_cit, v_res
    FROM identity.applicant WHERE id = NEW.applicant_id;
  IF v_cit = 'UZ' OR v_res = 'UZ' THEN
    NEW.store_audio := false;
    NEW.voice_agent_profile := 'NO_AUDIO';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER trg_intake_uz_no_audio BEFORE INSERT OR UPDATE ON intake.intake_session
  FOR EACH ROW EXECUTE FUNCTION intake.enforce_uz_no_audio();

-- 6. Role Grants (S1 Hardening: REVOKE direct privileged mutations & guard table; grant EXECUTE on SECURITY DEFINER wrappers)
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA identity, intake, matching TO app_core;
REVOKE ALL ON TABLE identity.privileged_op_guard FROM app_core, PUBLIC;
REVOKE DELETE, TRUNCATE ON TABLE identity.applicant FROM app_core, PUBLIC;
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE identity.consent_record FROM app_core, PUBLIC;
REVOKE ALL ON FUNCTION identity.delete_account_cascade(uuid), identity.ops_correct_applicant_profile(uuid, date, char(2), char(2), timestamptz, char(64)) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION identity.delete_account_cascade(uuid), identity.ops_correct_applicant_profile(uuid, date, char(2), char(2), timestamptz, char(64)) TO app_core;

-- migrate:down
DROP TRIGGER IF EXISTS trg_intake_uz_no_audio ON intake.intake_session;
DROP FUNCTION IF EXISTS intake.enforce_uz_no_audio();
DROP TRIGGER IF EXISTS trg_gate_match ON matching.eligibility_match;
DROP TRIGGER IF EXISTS trg_gate_voice_slot ON intake.voice_slot;
DROP TRIGGER IF EXISTS trg_gate_intake_session ON intake.intake_session;
DROP FUNCTION IF EXISTS identity.assert_applicant_profile_completed();
DROP TABLE IF EXISTS matching.eligibility_match CASCADE;
DROP SCHEMA IF EXISTS intake CASCADE;
DROP SCHEMA IF EXISTS identity CASCADE;
DROP SCHEMA IF EXISTS dbos_core CASCADE;
