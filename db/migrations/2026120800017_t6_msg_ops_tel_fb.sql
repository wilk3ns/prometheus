-- migrate:up
-- ENG-T6 §3 per TECH_CONSULT-19/-20/-21. 0001-0016 are frozen; this migration only adds, widens, re-bodies functions it owns,
-- and drops the T3 duplicate column identity.applicant.human_takeover_active (D-1).

-- 0. Superuser preamble (dbmate session; migrator is NOCREATEROLE, 0011:12). Cluster-wide NOLOGIN group roles.
--    LOGIN roles never live in migrations (consult-3 Q6): tel_ingest_login, fb_analyst_login, ops_api_login come from
--    db:dev-roles (local) / IaC + Key Vault (prod).
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['telemetry_writer','feedback_analyst_ro','ops_api'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = r) THEN
      EXECUTE pg_catalog.format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS', r);
    ELSIF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = r
                   AND (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolbypassrls)) THEN
      RAISE EXCEPTION 'T6_GROUP_ROLE_ATTRIBUTES_INVALID: %', r USING ERRCODE = '42501';
    END IF;
  END LOOP;
END $$;

SET LOCAL ROLE migrator;

-- A. Schemas (owner = migrator by construction)
CREATE SCHEMA msg;
CREATE SCHEMA ops;
CREATE SCHEMA tel;
CREATE SCHEMA fb;

-- B. ops ----------------------------------------------------------------------------------------------------------
CREATE TABLE ops.admin_user (
  id              uuid PRIMARY KEY,
  email           text NOT NULL UNIQUE CHECK (email = lower(email) AND email ~ '^[^@\s]+@[^@\s]+$'),
  display_name    text NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 80),
  role            text NOT NULL CHECK (role IN ('SUPER_ADMIN','OPS_MANAGER','WIKI_EDITOR','STUDENT_SUPPORT','FINANCE_ANALYST')),
  status          text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','SUSPENDED','REVOKED')),
  refund_cap_eur_cents bigint NULL CHECK (refund_cap_eur_cents IS NULL OR refund_cap_eur_cents >= 0),
  mfa_enrolled_at timestamptz NULL,
  last_login_at   timestamptz NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ops.admin_credential (
  id              uuid PRIMARY KEY,
  admin_user_id   uuid NOT NULL REFERENCES ops.admin_user(id) ON DELETE CASCADE,
  credential_id   bytea NOT NULL UNIQUE CHECK (octet_length(credential_id) BETWEEN 16 AND 1023),
  public_key_cose bytea NOT NULL CHECK (octet_length(public_key_cose) BETWEEN 32 AND 2048),
  aaguid          bytea NULL CHECK (aaguid IS NULL OR octet_length(aaguid) = 16),
  transports      text[] NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  revoked_at      timestamptz NULL
);
CREATE INDEX ix_admin_credential_user ON ops.admin_credential (admin_user_id) WHERE revoked_at IS NULL;

CREATE TABLE ops.admin_credential_counter (
  credential_id bytea PRIMARY KEY REFERENCES ops.admin_credential(credential_id) ON DELETE CASCADE,
  sign_count    bigint NOT NULL DEFAULT 0 CHECK (sign_count >= 0),
  last_used_at  timestamptz NULL
);

CREATE TABLE ops.admin_webauthn_challenge (
  challenge_sha256 char(64) PRIMARY KEY CHECK (challenge_sha256 ~ '^[0-9a-f]{64}$'),
  admin_user_id    uuid NULL REFERENCES ops.admin_user(id) ON DELETE CASCADE,   -- NULL only for usernameless LOGIN
  purpose          text NOT NULL CHECK (purpose IN ('LOGIN','STEP_UP')),
  action_type      text NULL CHECK (action_type IS NULL OR action_type ~ '^[A-Z][A-Z0-9_]{2,63}$'),
  payload_sha256   char(64) NULL CHECK (payload_sha256 IS NULL OR payload_sha256 ~ '^[0-9a-f]{64}$'),
  created_at       timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz NOT NULL,
  consumed_at      timestamptz NULL,
  CONSTRAINT chk_challenge_step_up_shape CHECK (purpose <> 'STEP_UP'
    OR (admin_user_id IS NOT NULL AND action_type IS NOT NULL AND payload_sha256 IS NOT NULL
        AND expires_at <= created_at + INTERVAL '120 seconds')),
  CONSTRAINT chk_challenge_login_ttl CHECK (purpose <> 'LOGIN' OR expires_at <= created_at + INTERVAL '300 seconds'),
  CONSTRAINT chk_challenge_consumed_in_window CHECK (consumed_at IS NULL OR consumed_at <= expires_at)
);
CREATE INDEX ix_admin_challenge_expiry ON ops.admin_webauthn_challenge (expires_at);

CREATE TABLE ops.admin_session (
  id               uuid PRIMARY KEY,
  admin_user_id    uuid NOT NULL REFERENCES ops.admin_user(id) ON DELETE CASCADE,
  session_jti_hash char(64) NOT NULL UNIQUE CHECK (session_jti_hash ~ '^[0-9a-f]{64}$'),
  amr_webauthn     boolean NOT NULL DEFAULT true CHECK (amr_webauthn),
  last_seen_at     timestamptz NOT NULL DEFAULT now(),
  created_at       timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz NOT NULL CHECK (expires_at <= created_at + INTERVAL '12 hours'),
  revoked_at       timestamptz NULL
);

CREATE TABLE ops.admin_audit_log (
  id                       bigserial PRIMARY KEY,
  event_uuid               uuid NOT NULL UNIQUE,
  admin_user_id            uuid NULL REFERENCES ops.admin_user(id),
  admin_role               text NOT NULL,
  action                   text NOT NULL CHECK (action ~ '^[A-Z][A-Z0-9_]{2,63}$'),
  target_type              text NOT NULL CHECK (target_type ~ '^[A-Z][A-Z0-9_]{2,63}$'),
  target_id                text NOT NULL CHECK (char_length(target_id) <= 128),
  before_json              jsonb NULL,
  after_json               jsonb NULL,
  reason                   text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 3 AND 500),
  step_up_challenge_sha256 char(64) NULL,
  ip_hmac                  char(64) NOT NULL CHECK (ip_hmac ~ '^[0-9a-f]{64}$'),
  created_at               timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_admin_audit_created ON ops.admin_audit_log (created_at DESC);
CREATE INDEX ix_admin_audit_target ON ops.admin_audit_log (target_type, target_id);
CREATE FUNCTION ops.forbid_audit_mutation() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, ops, pg_temp AS $$
BEGIN RAISE EXCEPTION 'ADMIN_AUDIT_LOG_APPEND_ONLY' USING ERRCODE = '42501'; END $$;
CREATE TRIGGER trg_admin_audit_no_mut BEFORE UPDATE OR DELETE ON ops.admin_audit_log
  FOR EACH ROW EXECUTE FUNCTION ops.forbid_audit_mutation();
CREATE TRIGGER trg_admin_audit_no_trunc BEFORE TRUNCATE ON ops.admin_audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION ops.forbid_audit_mutation();

CREATE TABLE ops.discrepancy_ticket (
  id                   uuid PRIMARY KEY,
  priority             text NOT NULL CHECK (priority IN ('P0','P1','P2')),
  category             text NOT NULL CHECK (category ~ '^[A-Z][A-Z0-9_]{2,63}$'),
  status               text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','IN_PROGRESS','RESOLVED','DISMISSED')),
  dedupe_key           text NOT NULL CHECK (char_length(dedupe_key) <= 200),
  applicant_id         uuid NULL REFERENCES identity.applicant(id) ON DELETE CASCADE,
  application_id       uuid NULL,
  wiki_node_id         text NULL,                      -- layer:node_key (wiki keys are text, not uuid)
  official_deadline_at timestamptz NULL,
  assignee_admin_id    uuid NULL REFERENCES ops.admin_user(id),
  summary_struct       jsonb NOT NULL CHECK (jsonb_typeof(summary_struct) = 'object'),
  tg_alert_sent_at     timestamptz NULL,
  tg_digest_roll_count integer NOT NULL DEFAULT 1 CHECK (tg_digest_roll_count >= 1),
  resolution_note      text NULL CHECK (resolution_note IS NULL OR char_length(resolution_note) <= 500),
  resolved_by_admin_id uuid NULL REFERENCES ops.admin_user(id),
  resolved_at          timestamptz NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  auto_resolvable      boolean NOT NULL DEFAULT false,
  CONSTRAINT chk_ticket_resolved_shape CHECK ((status IN ('RESOLVED','DISMISSED')) = (resolved_at IS NOT NULL))
);
CREATE UNIQUE INDEX uq_ops_ticket_open_dedupe ON ops.discrepancy_ticket (dedupe_key) WHERE status IN ('OPEN','IN_PROGRESS');
CREATE INDEX ix_ops_ticket_queue ON ops.discrepancy_ticket (status, priority, created_at);
CREATE INDEX ix_ops_ticket_unalerted ON ops.discrepancy_ticket (created_at) WHERE tg_alert_sent_at IS NULL;

CREATE FUNCTION ops.raise_ticket(p_id uuid, p_priority text, p_category text, p_dedupe_key text, p_applicant_id uuid,
    p_application_id uuid, p_wiki_node_id text, p_official_deadline_at timestamptz, p_summary jsonb, p_auto_resolvable boolean)
  RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, ops, pg_temp AS $$
DECLARE v_id uuid;
BEGIN
  INSERT INTO ops.discrepancy_ticket (id, priority, category, dedupe_key, applicant_id, application_id, wiki_node_id,
                                      official_deadline_at, summary_struct, auto_resolvable)
  VALUES (p_id, p_priority, p_category, p_dedupe_key, p_applicant_id, p_application_id, p_wiki_node_id,
          p_official_deadline_at, p_summary, coalesce(p_auto_resolvable, false))
  ON CONFLICT (dedupe_key) WHERE status IN ('OPEN','IN_PROGRESS')
  DO UPDATE SET tg_digest_roll_count = ops.discrepancy_ticket.tg_digest_roll_count + 1, updated_at = now()
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;
CREATE FUNCTION ops.ticket_mark_alerted(p_ids uuid[]) RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, ops, pg_temp AS $$
DECLARE v_n integer;
BEGIN
  UPDATE ops.discrepancy_ticket SET tg_alert_sent_at = coalesce(tg_alert_sent_at, now()), updated_at = now()
   WHERE id = ANY (p_ids);
  GET DIAGNOSTICS v_n = ROW_COUNT; RETURN v_n;
END $$;
CREATE FUNCTION ops.ticket_auto_resolve(p_dedupe_key text, p_note_code text) RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, ops, pg_temp AS $$
DECLARE v_n integer;
BEGIN
  IF p_note_code IS NULL OR p_note_code !~ '^[A-Z][A-Z0-9_]{2,63}$' THEN
    RAISE EXCEPTION 'TICKET_NOTE_CODE_INVALID' USING ERRCODE = '22023'; END IF;
  UPDATE ops.discrepancy_ticket SET status = 'RESOLVED', resolution_note = p_note_code, resolved_at = now(), updated_at = now()
   WHERE dedupe_key = p_dedupe_key AND status IN ('OPEN','IN_PROGRESS') AND auto_resolvable;
  GET DIAGNOSTICS v_n = ROW_COUNT; RETURN v_n;
END $$;

CREATE TABLE ops.alert_throttle_bucket (
  scope            text NOT NULL CHECK (scope IN ('GLOBAL_NON_P0','APPLICANT')),
  scope_key        text NOT NULL,                      -- '*' for GLOBAL_NON_P0, applicant uuid text for APPLICANT
  window_start     timestamptz NOT NULL,
  sent_count       integer NOT NULL DEFAULT 0 CHECK (sent_count >= 0),
  suppressed_count integer NOT NULL DEFAULT 0 CHECK (suppressed_count >= 0),
  digest_due_at    timestamptz NULL,
  digest_sent_at   timestamptz NULL,
  PRIMARY KEY (scope, scope_key, window_start),
  CONSTRAINT chk_throttle_scope_key CHECK ((scope = 'GLOBAL_NON_P0' AND scope_key = '*')
    OR (scope = 'APPLICANT' AND scope_key ~ '^[0-9a-f-]{36}$'))
);

CREATE TABLE ops.system_feature_flag (
  flag_key            text PRIMARY KEY CHECK (flag_key ~ '^[a-z][a-z0-9_]{2,63}$'),
  enabled             boolean NOT NULL DEFAULT false,
  source              text NOT NULL DEFAULT 'SEED' CHECK (source IN ('SEED','ADMIN','BREAKER')),
  updated_by_admin_id uuid NULL REFERENCES ops.admin_user(id),
  reason              text NULL CHECK (reason IS NULL OR char_length(btrim(reason)) BETWEEN 3 AND 500),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_flag_admin_attrib CHECK (source <> 'ADMIN' OR (updated_by_admin_id IS NOT NULL AND reason IS NOT NULL))
);
INSERT INTO ops.system_feature_flag (flag_key) VALUES
  ('cold_utm_chat_first'),('retarget_only_30pct'),('scale_pause'),('seed_breaker_thresholds'),
  ('market_block_az'),('market_block_ua'),('market_block_kz'),('market_block_ge'),('market_block_uz'),
  ('whatsapp_enabled');

CREATE TABLE ops.break_glass_grant (
  id                       uuid PRIMARY KEY,
  admin_user_id            uuid NOT NULL REFERENCES ops.admin_user(id) ON DELETE CASCADE,
  target_kind              text NOT NULL CHECK (target_kind IN ('APPLICANT_PII','DOCUMENT')),
  applicant_id             uuid NOT NULL REFERENCES identity.applicant(id) ON DELETE CASCADE,
  document_id              uuid NULL REFERENCES vault.document(id) ON DELETE CASCADE,
  reason                   text NOT NULL CHECK (char_length(btrim(reason)) >= 20 AND char_length(reason) <= 500),
  step_up_challenge_sha256 char(64) NOT NULL UNIQUE,
  granted_at               timestamptz NOT NULL DEFAULT now(),
  expires_at               timestamptz NOT NULL,
  revoked_at               timestamptz NULL,
  CONSTRAINT chk_break_glass_ttl CHECK (expires_at > granted_at AND expires_at <= granted_at + INTERVAL '300 seconds'),
  CONSTRAINT chk_break_glass_doc CHECK ((target_kind = 'DOCUMENT') = (document_id IS NOT NULL))
);
CREATE INDEX ix_break_glass_active ON ops.break_glass_grant (admin_user_id, expires_at);

CREATE TABLE ops.sibling_card_override (
  id                            uuid PRIMARY KEY,
  stripe_card_fingerprint_hmac  char(64) NOT NULL CHECK (stripe_card_fingerprint_hmac ~ '^[0-9a-f]{64}$'),
  admission_season              varchar(32) NOT NULL,
  distinct_passport_hmac        char(64) NOT NULL CHECK (distinct_passport_hmac ~ '^[0-9a-f]{64}$'),
  order_id                      uuid NOT NULL REFERENCES commerce."order"(id),
  admin_user_id                 uuid NOT NULL REFERENCES ops.admin_user(id),
  reason                        text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 20 AND 500),
  step_up_challenge_sha256      char(64) NOT NULL UNIQUE,
  created_at                    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_sibling_override UNIQUE (stripe_card_fingerprint_hmac, admission_season, distinct_passport_hmac)
);
CREATE FUNCTION ops.guard_sibling_override_cap() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, ops, pg_temp AS $$
DECLARE v_n integer;
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'SIBLING_OVERRIDE_REQUIRES_READ_COMMITTED' USING ERRCODE = '25000'; END IF;
  -- READ COMMITTED: the volatile trigger's next statement takes a fresh snapshot after the lock (DERIVED; IT proves it)
  PERFORM pg_catalog.pg_advisory_xact_lock(7419, pg_catalog.hashtext(NEW.stripe_card_fingerprint_hmac || ':' || NEW.admission_season));
  SELECT count(DISTINCT distinct_passport_hmac) INTO v_n FROM ops.sibling_card_override
   WHERE stripe_card_fingerprint_hmac = NEW.stripe_card_fingerprint_hmac AND admission_season = NEW.admission_season;
  IF v_n >= 2 THEN RAISE EXCEPTION 'SIBLING_OVERRIDE_CAP_REACHED' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_sibling_override_cap BEFORE INSERT ON ops.sibling_card_override
  FOR EACH ROW EXECUTE FUNCTION ops.guard_sibling_override_cap();

-- WebAuthn trust-root RPCs (ADR-020)
CREATE FUNCTION ops.fn_advance_credential_counter(p_credential_id bytea, p_new_count bigint) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, ops, pg_temp AS $$
BEGIN
  UPDATE ops.admin_credential_counter c SET sign_count = p_new_count, last_used_at = now()
    FROM ops.admin_credential k
   WHERE c.credential_id = p_credential_id AND k.credential_id = c.credential_id AND k.revoked_at IS NULL
     AND (p_new_count > c.sign_count OR (p_new_count = 0 AND c.sign_count = 0));
  IF NOT FOUND THEN RAISE EXCEPTION 'WEBAUTHN_COUNTER_REJECTED' USING ERRCODE = '42501'; END IF;
END $$;
CREATE FUNCTION ops.enroll_admin_credential(p_id uuid, p_admin_user_id uuid, p_credential_id bytea, p_public_key_cose bytea,
    p_aaguid bytea, p_transports text[], p_sign_count bigint) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, ops, pg_temp AS $$
BEGIN
  INSERT INTO ops.admin_credential (id, admin_user_id, credential_id, public_key_cose, aaguid, transports)
  VALUES (p_id, p_admin_user_id, p_credential_id, p_public_key_cose, p_aaguid, p_transports);
  INSERT INTO ops.admin_credential_counter (credential_id, sign_count) VALUES (p_credential_id, p_sign_count);
  UPDATE ops.admin_user SET mfa_enrolled_at = coalesce(mfa_enrolled_at, now()) WHERE id = p_admin_user_id;
  RETURN p_id;
END $$;
CREATE FUNCTION ops.revoke_admin_credential(p_credential_id bytea) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, ops, pg_temp AS $$
BEGIN
  UPDATE ops.admin_credential SET revoked_at = coalesce(revoked_at, now()) WHERE credential_id = p_credential_id;
  UPDATE ops.admin_session s SET revoked_at = coalesce(s.revoked_at, now())
    FROM ops.admin_credential k WHERE k.credential_id = p_credential_id AND s.admin_user_id = k.admin_user_id;
END $$;
-- admin_user create / role change / suspend: migrator CLI (`pnpm ops:admin …` as migrator_local SET ROLE migrator), no RPC.

-- C. msg -----------------------------------------------------------------------------------------------------------
CREATE TABLE msg.delivery_group (                     -- per-message-family VÕS §55 aggregate across recipients
  group_key          text PRIMARY KEY CHECK (group_key ~ '^[a-z_]{3,32}:[0-9a-f-]{36}(:[a-z0-9_]{1,32})?$'),
  kind               text NOT NULL CHECK (kind IN ('RECEIPT','SCENARIO_A','DEADLINE','NON_CRITICAL')),
  order_id           uuid NULL,
  application_id     uuid NULL,
  status             text NOT NULL DEFAULT 'PENDING'
                     CHECK (status IN ('PENDING','DELIVERED','DELIVERY_BOUNCED_PORTAL_FALLBACK')),
  first_delivered_at timestamptz NULL,
  all_bounced_at     timestamptz NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_group_status_shape CHECK (
       (status = 'PENDING' AND first_delivered_at IS NULL AND all_bounced_at IS NULL)
    OR (status = 'DELIVERED' AND first_delivered_at IS NOT NULL)
    OR (status = 'DELIVERY_BOUNCED_PORTAL_FALLBACK' AND first_delivered_at IS NULL AND all_bounced_at IS NOT NULL))
);

CREATE TABLE msg.outbox (
  id                            uuid PRIMARY KEY,
  idempotency_key               text NOT NULL UNIQUE CHECK (char_length(idempotency_key) <= 200),
  delivery_group_key            text NULL REFERENCES msg.delivery_group(group_key),
  applicant_id                  uuid NULL REFERENCES identity.applicant(id) ON DELETE CASCADE,  -- owner, also for PAYER/GUARDIAN rows
  order_id                      uuid NULL,
  application_id                uuid NULL,
  recipient_role                text NOT NULL DEFAULT 'APPLICANT' CHECK (recipient_role IN ('APPLICANT','GUARDIAN','PAYER')),
  channel                       text NOT NULL CHECK (channel IN ('EMAIL','TELEGRAM','IN_APP')),
  purpose                       text NOT NULL CHECK (purpose IN ('TRANSACTIONAL','SECURITY','DISCREPANCY','FEEDBACK','MARKETING')),
  recipient_hmac                char(64) NOT NULL CHECK (recipient_hmac ~ '^[0-9a-f]{64}$'),
  recipient_override_ciphertext bytea NULL,            -- AES-256-GCM envelope (§M-A F-34); NULLed on DELIVERED/BOUNCED_HARD
  template_key                  text NOT NULL CHECK (template_key ~ '^[a-z][a-z0-9_.]{2,95}$'),
  locale                        text NOT NULL CHECK (locale IN ('az','ru','en')),
  payload_json                  jsonb NOT NULL CHECK (jsonb_typeof(payload_json) = 'object'),  -- 0 PII (assertZeroPii at enqueue)
  list_unsubscribe              boolean NOT NULL DEFAULT false,
  status                        text NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED','SENDING','SENT','DELIVERED',
                                  'BOUNCED_SOFT','BOUNCED_HARD','COMPLAINT','SUPPRESSED','FAILED')),
  provider_message_id           text NULL UNIQUE,
  attempts                      integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 20),
  next_attempt_at               timestamptz NULL,
  last_error_code               text NULL CHECK (last_error_code IS NULL OR last_error_code ~ '^[A-Z0-9_]{2,64}$'),
  cost_usd_micros               bigint NOT NULL DEFAULT 0 CHECK (cost_usd_micros >= 0),
  created_at                    timestamptz NOT NULL DEFAULT now(),
  sent_at                       timestamptz NULL,
  delivered_at                  timestamptz NULL,
  CONSTRAINT chk_outbox_feedback_free CHECK (NOT (purpose = 'FEEDBACK' AND cost_usd_micros > 0)),       -- FIN-FB-01
  CONSTRAINT chk_outbox_override_role CHECK (recipient_role <> 'APPLICANT' OR recipient_override_ciphertext IS NULL),
  CONSTRAINT chk_outbox_provider_id CHECK (status NOT IN ('SENT','DELIVERED','BOUNCED_HARD','COMPLAINT') OR provider_message_id IS NOT NULL),
  CONSTRAINT chk_outbox_marketing_email_only_unsub CHECK (purpose <> 'MARKETING' OR channel <> 'EMAIL' OR list_unsubscribe)
);
CREATE INDEX ix_outbox_due ON msg.outbox (next_attempt_at) WHERE status IN ('QUEUED','BOUNCED_SOFT');
CREATE INDEX ix_outbox_group ON msg.outbox (delivery_group_key) WHERE delivery_group_key IS NOT NULL;
CREATE INDEX ix_outbox_applicant ON msg.outbox (applicant_id);

CREATE TABLE msg.email_suppression (
  recipient_hmac    char(64) PRIMARY KEY CHECK (recipient_hmac ~ '^[0-9a-f]{64}$'),
  reason            text NOT NULL CHECK (reason IN ('HARD_BOUNCE','COMPLAINT')),
  provider_event_id text NULL,
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE msg.email_webhook_event (
  provider_event_id text PRIMARY KEY CHECK (char_length(provider_event_id) <= 128),
  outbox_id         uuid NULL REFERENCES msg.outbox(id) ON DELETE SET NULL,
  event_type        text NOT NULL CHECK (event_type IN ('SENT','DELIVERED','BOUNCED_SOFT','BOUNCED_HARD','COMPLAINT','DEFERRED','UNKNOWN_MESSAGE')),
  diagnostic_code   text NULL CHECK (diagnostic_code IS NULL OR diagnostic_code ~ '^[0-9A-Za-z._ -]{1,64}$'),
  received_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE msg.vault_upload_deeplink (
  token_hash   char(64) PRIMARY KEY CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  applicant_id uuid NOT NULL REFERENCES identity.applicant(id) ON DELETE CASCADE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  consumed_at  timestamptz NULL,
  CONSTRAINT chk_deeplink_ttl CHECK (expires_at > created_at AND expires_at <= created_at + INTERVAL '15 minutes')
);

CREATE TABLE msg.conversation_thread (
  id                     uuid PRIMARY KEY,
  applicant_id           uuid NOT NULL UNIQUE REFERENCES identity.applicant(id) ON DELETE CASCADE,
  human_takeover_active  boolean NOT NULL DEFAULT false,
  takeover_admin_id      uuid NULL REFERENCES ops.admin_user(id),
  takeover_started_at    timestamptz NULL,
  takeover_reason_code   text NULL CHECK (takeover_reason_code IS NULL OR takeover_reason_code ~ '^[A-Z_]{3,48}$'),
  ai_disclosure_shown_at timestamptz NULL,
  last_message_at        timestamptz NULL,
  created_at             timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_takeover_shape CHECK (human_takeover_active = (takeover_started_at IS NOT NULL))
);

CREATE TABLE msg.conversation_message (
  id                     uuid PRIMARY KEY,
  thread_id              uuid NOT NULL REFERENCES msg.conversation_thread(id) ON DELETE CASCADE,
  applicant_id           uuid NOT NULL REFERENCES identity.applicant(id) ON DELETE CASCADE,
  channel                text NOT NULL CHECK (channel IN ('WEB','TELEGRAM','OPS_CONSOLE')),
  direction              text NOT NULL CHECK (direction IN ('INBOUND','OUTBOUND_AI','OUTBOUND_HUMAN','SYSTEM')),
  provider_msg_id        text NULL,
  content_scrubbed       text NOT NULL CHECK (char_length(content_scrubbed) <= 4096),
  pii_scrubbed           boolean NOT NULL DEFAULT true CHECK (pii_scrubbed),
  is_ai_generated        boolean NOT NULL DEFAULT false,
  model_provider         text NULL,
  model_version          text NULL,
  prompt_version         text NULL,
  grounded_sources_json  jsonb NULL,
  claim_validator_result text NOT NULL DEFAULT 'NOT_APPLICABLE' CHECK (claim_validator_result IN
                         ('PASSED','REPAIRED','FALLBACK_SAFE','BLOCKED','HUMAN_ESCALATED','NOT_APPLICABLE')),
  admin_user_id          uuid NULL REFERENCES ops.admin_user(id),
  idempotency_key        text NOT NULL UNIQUE,
  created_at             timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_msg_ai_shape CHECK ((direction = 'OUTBOUND_AI') = is_ai_generated),
  CONSTRAINT chk_msg_human_shape CHECK ((direction = 'OUTBOUND_HUMAN') = (admin_user_id IS NOT NULL))
);
CREATE UNIQUE INDEX uq_conv_msg_provider ON msg.conversation_message (channel, provider_msg_id) WHERE provider_msg_id IS NOT NULL;
CREATE INDEX ix_conv_msg_thread ON msg.conversation_message (thread_id, created_at DESC);

CREATE TABLE msg.telegram_update_dedupe (
  update_id   bigint PRIMARY KEY,
  received_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_tg_dedupe_age ON msg.telegram_update_dedupe (received_at);   -- purge > 7d in the 60 s sweep

-- D. fb ------------------------------------------------------------------------------------------------------------
CREATE TABLE fb.ai_feedback_event (
  id                       uuid PRIMARY KEY,
  applicant_id             uuid NOT NULL REFERENCES identity.applicant(id) ON DELETE CASCADE,  -- for PARENT: the order owner
  order_id                 uuid NULL,
  respondent_role          text NOT NULL CHECK (respondent_role IN ('APPLICANT','PARENT')),
  subject_type             text NOT NULL CHECK (subject_type IN ('COUNSELOR_REPLY','DOC_VERDICT','ESSAY_REVIEW','BLUEPRINT',
                                                 'MATCH_RESULT','VOICE_INTAKE','CHECKOUT','PARENT_PAY')),
  target_id                text NOT NULL CHECK (target_id ~ '^([0-9a-f-]{36}|[A-Z0-9_:.-]{1,64})$'),
  surface_code             text NOT NULL CHECK (surface_code ~ '^[a-z][a-z0-9_.]{2,63}$'),
  sentiment                text NOT NULL CHECK (sentiment IN ('UP','DOWN','NEUTRAL')),
  reason_codes             text[] NOT NULL DEFAULT '{}' CHECK (cardinality(reason_codes) <= 4
                             AND array_to_string(reason_codes, ',') ~ '^([A-Z_]{2,40}(,[A-Z_]{2,40})*)?$'),
  comment_redacted         varchar(350) NULL,
  route                    text NULL,
  prompt_version           text NULL,
  phone_hmac               char(64) NULL,
  card_fingerprint_hmac    char(64) NULL,
  alert_dispatched_at      timestamptz NULL,
  loop_resolved_at         timestamptz NULL,
  loop_resolved_by_admin_id uuid NULL REFERENCES ops.admin_user(id),
  created_at               timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_fb_parent_order CHECK (respondent_role <> 'PARENT' OR order_id IS NOT NULL),
  CONSTRAINT uq_fb_event UNIQUE NULLS NOT DISTINCT (applicant_id, respondent_role, order_id, subject_type, target_id, surface_code)
);
CREATE INDEX ix_fb_event_created ON fb.ai_feedback_event (created_at DESC);

CREATE TABLE fb.ai_implicit_signal (
  id           uuid PRIMARY KEY,
  applicant_id uuid NOT NULL REFERENCES identity.applicant(id) ON DELETE CASCADE,
  signal_kind  text NOT NULL CHECK (signal_kind IN ('REGENERATE','COPY','ABANDON','REASK','ESCALATE','DWELL')),
  subject_type text NOT NULL,
  target_id    text NOT NULL CHECK (target_id ~ '^([0-9a-f-]{36}|[A-Z0-9_:.-]{1,64})$'),
  value_num    numeric(10,3) NULL,
  occurred_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_fb_implicit_applicant ON fb.ai_implicit_signal (applicant_id, occurred_at DESC);

CREATE TABLE fb.feedback_fatigue_state (
  applicant_id          uuid PRIMARY KEY REFERENCES identity.applicant(id) ON DELETE CASCADE,
  season_code           varchar(32) NULL,
  last_prompt_at        timestamptz NULL,
  window_7d_start       timestamptz NULL,
  prompts_in_window     smallint NOT NULL DEFAULT 0 CHECK (prompts_in_window BETWEEN 0 AND 2),
  dismiss_level         smallint NOT NULL DEFAULT 0 CHECK (dismiss_level BETWEEN 0 AND 3),   -- 0 none,1=7d,2=30d,3=season
  dismiss_until         timestamptz NULL,
  surface_cooldowns_json jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(surface_cooldowns_json) = 'object'),
  updated_at            timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE fb.parent_feedback_token (
  token_sha256 char(64) PRIMARY KEY CHECK (token_sha256 ~ '^[0-9a-f]{64}$'),
  applicant_id uuid NOT NULL REFERENCES identity.applicant(id) ON DELETE CASCADE,
  order_id     uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  consumed_at  timestamptz NULL,
  CONSTRAINT chk_pfb_ttl CHECK (expires_at > created_at AND expires_at <= created_at + INTERVAL '15 minutes')
);

CREATE VIEW fb.feedback_clustering_source_v WITH (security_barrier = true) AS
  SELECT e.id, e.subject_type, e.surface_code, e.sentiment, e.reason_codes, e.comment_redacted,
         (e.created_at AT TIME ZONE 'UTC')::date AS day_utc
    FROM fb.ai_feedback_event e
   WHERE e.comment_redacted IS NOT NULL;          -- 0 applicant_id / order_id / hmac columns

-- E. tel -----------------------------------------------------------------------------------------------------------
CREATE TABLE tel.analytics_session (
  session_id         uuid NOT NULL,
  started_at         timestamptz NOT NULL,
  applicant_id       uuid NULL,                  -- stitched via fn; unlinked on U-2 (no FK into a partitioned table)
  is_parent_session  boolean NOT NULL DEFAULT false,
  locale             text NULL CHECK (locale IS NULL OR locale IN ('az','ru','en')),
  country_iso2       char(2) NULL CHECK (country_iso2 IS NULL OR country_iso2 ~ '^[A-Z]{2}$'),  -- CDN country header, never IP
  device_class       text NOT NULL DEFAULT 'UNKNOWN' CHECK (device_class IN ('MOBILE','DESKTOP','TABLET','BOT','UNKNOWN')),
  utm_source         varchar(64) NULL CHECK (utm_source IS NULL OR utm_source ~ '^[a-z0-9_.-]{1,64}$'),
  utm_medium         varchar(64) NULL CHECK (utm_medium IS NULL OR utm_medium ~ '^[a-z0-9_.-]{1,64}$'),
  utm_campaign       varchar(64) NULL CHECK (utm_campaign IS NULL OR utm_campaign ~ '^[a-z0-9_.-]{1,64}$'),
  landing_path_norm  text NULL CHECK (landing_path_norm IS NULL OR char_length(landing_path_norm) <= 256),
  referrer_host      text NULL CHECK (referrer_host IS NULL OR referrer_host ~ '^[a-z0-9.-]{1,253}$'),
  PRIMARY KEY (session_id, started_at)
) PARTITION BY RANGE (started_at);
CREATE TABLE tel.analytics_session_default PARTITION OF tel.analytics_session DEFAULT;
CREATE INDEX ix_tel_session_applicant ON tel.analytics_session (applicant_id) WHERE applicant_id IS NOT NULL;
CREATE INDEX ix_tel_session_id ON tel.analytics_session (session_id);

CREATE TABLE tel.user_behavior_event (
  event_id     uuid NOT NULL,
  occurred_at  timestamptz NOT NULL,
  session_id   uuid NOT NULL,
  applicant_id uuid NULL,
  event_name   text NOT NULL CHECK (event_name ~ '^[a-z][a-z0-9_]{2,63}$'),
  authority    text NOT NULL CHECK (authority IN ('CLIENT','SERVER_AUTHORITATIVE')),
  path_norm    text NULL CHECK (path_norm IS NULL OR char_length(path_norm) <= 256),
  props_json   jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(props_json) = 'object' AND octet_length(props_json::text) <= 2048),
  PRIMARY KEY (event_id, occurred_at)
) PARTITION BY RANGE (occurred_at);
CREATE TABLE tel.user_behavior_event_default PARTITION OF tel.user_behavior_event DEFAULT;
CREATE INDEX ix_tel_event_applicant ON tel.user_behavior_event (applicant_id) WHERE applicant_id IS NOT NULL;
CREATE INDEX ix_tel_event_session ON tel.user_behavior_event (session_id);

CREATE TABLE tel.funnel_step_snapshot (
  day             date NOT NULL,
  funnel_key      text NOT NULL CHECK (funnel_key ~ '^[a-z][a-z0-9_]{2,63}$'),
  step_key        text NOT NULL CHECK (step_key ~ '^[a-z][a-z0-9_]{2,63}$'),
  segment_key     text NOT NULL DEFAULT '*',
  distinct_actors integer NOT NULL CHECK (distinct_actors = 0 OR distinct_actors >= 5),
  suppressed      boolean NOT NULL DEFAULT false,
  PRIMARY KEY (day, funnel_key, step_key, segment_key)
);

CREATE TABLE tel.product_experiment (
  experiment_key      text PRIMARY KEY CHECK (experiment_key ~ '^[a-z][a-z0-9_]{2,63}$'),
  slot_key            text NOT NULL,
  variants_json       jsonb NOT NULL CHECK (jsonb_typeof(variants_json) = 'array' AND jsonb_array_length(variants_json) BETWEEN 2 AND 4),
  status              text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','RUNNING','STOPPED')),
  traffic_pct         smallint NOT NULL DEFAULT 0 CHECK (traffic_pct BETWEEN 0 AND 100),
  created_by_admin_id uuid NOT NULL REFERENCES ops.admin_user(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  started_at          timestamptz NULL,
  stopped_at          timestamptz NULL,
  CONSTRAINT chk_experiment_safe_slot_prefix CHECK (
    slot_key ~ '^(landing|wiki_ui|onboarding_copy|match_layout|parent_faq)\.[a-z0-9_]+$'
    AND slot_key !~ '(legal|pricing|price|promo|vat|refund|otp|turnstile|voice|vault|biometric|consent|disclosure|checkout)')
);

CREATE TABLE tel.experiment_assignment (
  experiment_key text NOT NULL REFERENCES tel.product_experiment(experiment_key) ON DELETE CASCADE,
  subject_kind   text NOT NULL CHECK (subject_kind IN ('SESSION','APPLICANT')),
  subject_key    uuid NOT NULL,
  variant        text NOT NULL CHECK (variant ~ '^[a-z0-9_]{1,32}$'),
  assigned_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (experiment_key, subject_kind, subject_key)
);
CREATE INDEX ix_tel_assignment_subject ON tel.experiment_assignment (subject_kind, subject_key);

-- Observatory MVs: created WITH DATA (empty at migrate) so CONCURRENTLY works from the first refresh; each has a
-- plain-column unique index covering all rows (CONCURRENTLY precondition).
CREATE MATERIALIZED VIEW tel.mv_funnel_step_daily AS
  SELECT (e.occurred_at AT TIME ZONE 'UTC')::date AS day, e.event_name AS step_key,
         count(DISTINCT coalesce(e.applicant_id, e.session_id))::integer AS distinct_actors, count(*)::bigint AS events
    FROM tel.user_behavior_event e
   WHERE e.occurred_at >= now() - INTERVAL '90 days'
   GROUP BY 1, 2;
CREATE UNIQUE INDEX uq_mv_funnel_step_daily ON tel.mv_funnel_step_daily (day, step_key);

CREATE MATERIALIZED VIEW tel.mv_dual_buyer_live AS
  SELECT (o.paid_at AT TIME ZONE 'UTC')::date AS day, coalesce(o.paid_by_role, 'UNKNOWN') AS paid_by_role,
         count(*)::integer AS paid_orders, sum(o.gross_eur_cents)::bigint AS gross_eur_cents
    FROM commerce."order" o
   WHERE o.paid_at IS NOT NULL AND o.paid_at >= now() - INTERVAL '90 days' AND o.order_kind = 'CART'
   GROUP BY 1, 2;
CREATE UNIQUE INDEX uq_mv_dual_buyer_live ON tel.mv_dual_buyer_live (day, paid_by_role);

CREATE MATERIALIZED VIEW tel.mv_hook_to_revenue AS
  WITH first_touch AS (
    SELECT DISTINCT ON (s.applicant_id) s.applicant_id,
           coalesce(s.utm_source, '(none)') AS utm_source, coalesce(s.utm_campaign, '(none)') AS utm_campaign
      FROM tel.analytics_session s WHERE s.applicant_id IS NOT NULL
     ORDER BY s.applicant_id, s.started_at)
  SELECT (date_trunc('week', o.paid_at AT TIME ZONE 'UTC'))::date AS week, f.utm_source, f.utm_campaign,
         count(DISTINCT o.applicant_id)::integer AS buyers, count(*)::integer AS paid_orders,
         sum(o.gross_eur_cents)::bigint AS gross_eur_cents
    FROM commerce."order" o JOIN first_touch f ON f.applicant_id = o.applicant_id
   WHERE o.paid_at IS NOT NULL
   GROUP BY 1, 2, 3;
CREATE UNIQUE INDEX uq_mv_hook_to_revenue ON tel.mv_hook_to_revenue (week, utm_source, utm_campaign);

CREATE MATERIALIZED VIEW tel.mv_weekly_cohorts AS
  SELECT (date_trunc('week', a.created_at AT TIME ZONE 'UTC'))::date AS cohort_week,
         ((date_trunc('week', e.occurred_at AT TIME ZONE 'UTC')::date
           - date_trunc('week', a.created_at AT TIME ZONE 'UTC')::date) / 7)::integer AS week_offset,
         count(DISTINCT a.id)::integer AS active_applicants
    FROM identity.applicant a JOIN tel.user_behavior_event e ON e.applicant_id = a.id
   WHERE a.created_at >= now() - INTERVAL '180 days'
   GROUP BY 1, 2;
CREATE UNIQUE INDEX uq_mv_weekly_cohorts ON tel.mv_weekly_cohorts (cohort_week, week_offset);

CREATE FUNCTION tel.ensure_monthly_partitions(p_months_ahead integer) RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, tel, pg_temp AS $$
DECLARE v_tbl text; v_col text; v_lo timestamptz; v_hi timestamptz; v_part text; v_n integer := 0; i integer;
BEGIN
  IF p_months_ahead IS NULL OR p_months_ahead < 0 OR p_months_ahead > 12 THEN
    RAISE EXCEPTION 'PARTITION_HORIZON_OUT_OF_RANGE' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(7417, 1);
  FOR v_tbl, v_col IN SELECT * FROM (VALUES ('analytics_session','started_at'), ('user_behavior_event','occurred_at')) t(a, b) LOOP
    FOR i IN 0..p_months_ahead LOOP
      v_lo := (pg_catalog.date_trunc('month', now() AT TIME ZONE 'UTC') + pg_catalog.make_interval(months => i)) AT TIME ZONE 'UTC';
      v_hi := ((v_lo AT TIME ZONE 'UTC') + INTERVAL '1 month') AT TIME ZONE 'UTC';
      v_part := pg_catalog.format('%s_p%s', v_tbl, pg_catalog.to_char(v_lo AT TIME ZONE 'UTC', 'YYYYMM'));
      CONTINUE WHEN pg_catalog.to_regclass(pg_catalog.format('tel.%I', v_part)) IS NOT NULL;
      -- inserts would race the DEFAULT->partition move: block the parent for the move (fixed order: sessions, then events)
      EXECUTE pg_catalog.format('LOCK TABLE tel.%I IN ACCESS EXCLUSIVE MODE', v_tbl);
      CONTINUE WHEN pg_catalog.to_regclass(pg_catalog.format('tel.%I', v_part)) IS NOT NULL;
      EXECUTE pg_catalog.format('CREATE TEMP TABLE t6_part_move ON COMMIT DROP AS SELECT * FROM tel.%I WHERE %I >= %L AND %I < %L',
                                v_tbl || '_default', v_col, v_lo, v_col, v_hi);
      EXECUTE pg_catalog.format('DELETE FROM tel.%I WHERE %I >= %L AND %I < %L', v_tbl || '_default', v_col, v_lo, v_col, v_hi);
      EXECUTE pg_catalog.format('CREATE TABLE tel.%I PARTITION OF tel.%I FOR VALUES FROM (%L) TO (%L)', v_part, v_tbl, v_lo, v_hi);
      EXECUTE pg_catalog.format('INSERT INTO tel.%I SELECT * FROM pg_temp.t6_part_move', v_tbl);
      DROP TABLE pg_temp.t6_part_move;
      v_n := v_n + 1;
    END LOOP;
  END LOOP;
  RETURN v_n;
END $$;

CREATE FUNCTION tel.drop_expired_partitions() RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, tel, pg_temp AS $$
DECLARE r record; v_hi timestamptz; v_n integer := 0;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(7417, 1);
  DELETE FROM tel.analytics_session   WHERE applicant_id IS NULL AND started_at  < now() - INTERVAL '90 days';
  DELETE FROM tel.analytics_session_default   WHERE started_at  < now() - INTERVAL '180 days';
  DELETE FROM tel.user_behavior_event WHERE applicant_id IS NULL AND occurred_at < now() - INTERVAL '90 days';
  DELETE FROM tel.user_behavior_event_default WHERE occurred_at < now() - INTERVAL '180 days';
  FOR r IN SELECT c.relname FROM pg_catalog.pg_inherits i
             JOIN pg_catalog.pg_class c ON c.oid = i.inhrelid
             JOIN pg_catalog.pg_class p ON p.oid = i.inhparent
             JOIN pg_catalog.pg_namespace n ON n.oid = p.relnamespace
            WHERE n.nspname = 'tel' AND p.relname IN ('analytics_session','user_behavior_event') AND c.relname ~ '_p[0-9]{6}$'
            ORDER BY (p.relname = 'analytics_session') DESC, c.relname LOOP  -- sessions before events: same order as erasure/stitch (M-1)
    v_hi := ((pg_catalog.to_date(pg_catalog.right(r.relname, 6), 'YYYYMM'))::timestamp + INTERVAL '1 month') AT TIME ZONE 'UTC';
    IF v_hi <= now() - INTERVAL '180 days' THEN
      EXECUTE pg_catalog.format('DROP TABLE tel.%I', r.relname);
      v_n := v_n + 1;
    END IF;
  END LOOP;
  RETURN v_n;
END $$;

CREATE FUNCTION tel.fn_stitch_session_applicant(p_session_id uuid, p_applicant_id uuid) RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, tel, identity, pg_temp AS $$
DECLARE v_n integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM identity.applicant WHERE id = p_applicant_id AND NOT analytics_opt_out) THEN RETURN 0; END IF;
  UPDATE tel.analytics_session SET applicant_id = p_applicant_id
   WHERE session_id = p_session_id AND applicant_id IS NULL AND started_at >= now() - INTERVAL '30 days';
  GET DIAGNOSTICS v_n = ROW_COUNT;
  UPDATE tel.user_behavior_event SET applicant_id = p_applicant_id
   WHERE session_id = p_session_id AND applicant_id IS NULL AND occurred_at >= now() - INTERVAL '30 days';
  RETURN v_n;
END $$;

CREATE FUNCTION tel.refresh_observatory_views() RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, tel, pg_temp AS $$
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(7417, 1);   -- one tel-maintenance lock with ensure/drop (A-3)
  REFRESH MATERIALIZED VIEW CONCURRENTLY tel.mv_funnel_step_daily;
  REFRESH MATERIALIZED VIEW CONCURRENTLY tel.mv_dual_buyer_live;
  REFRESH MATERIALIZED VIEW CONCURRENTLY tel.mv_hook_to_revenue;
  REFRESH MATERIALIZED VIEW CONCURRENTLY tel.mv_weekly_cohorts;
END $$;

CREATE FUNCTION tel.snapshot_funnel_day(p_day date) RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, tel, pg_temp AS $$
DECLARE v_n integer;
BEGIN
  INSERT INTO tel.funnel_step_snapshot (day, funnel_key, step_key, segment_key, distinct_actors, suppressed)
  SELECT m.day, 'default', m.step_key, '*',
         CASE WHEN m.distinct_actors >= 5 THEN m.distinct_actors ELSE 0 END, m.distinct_actors < 5
    FROM tel.mv_funnel_step_daily m WHERE m.day = p_day
  ON CONFLICT (day, funnel_key, step_key, segment_key)
  DO UPDATE SET distinct_actors = EXCLUDED.distinct_actors, suppressed = EXCLUDED.suppressed;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END $$;

-- F. econ ----------------------------------------------------------------------------------------------------------
ALTER TABLE econ.ai_usage_ledger DROP CONSTRAINT ai_usage_ledger_subsystem_check;
ALTER TABLE econ.ai_usage_ledger ADD CONSTRAINT ai_usage_ledger_subsystem_check CHECK (subsystem IN
  ('WIKI_BASELINE','WIKI_DEEP_VERIFY','MATCHING','VOICE','INTAKE_CHAT','DOC_VLM','ESSAY_REVIEW','COUNSELOR','FEEDBACK_CLUSTERING'));
ALTER TABLE econ.ai_usage_ledger DROP CONSTRAINT ai_usage_ledger_outcome_check;
ALTER TABLE econ.ai_usage_ledger ADD CONSTRAINT ai_usage_ledger_outcome_check CHECK (outcome IN
  ('OK','SCHEMA_INVALID','ABSTAIN','BUDGET','DEADLINE','POLICY_DENIED','ERROR','HEDGE_CANCELLED'));

CREATE TABLE econ.counselor_usage (                  -- F-14: per-applicant quota source (units: integer USD micros)
  applicant_id        uuid NOT NULL REFERENCES identity.applicant(id) ON DELETE CASCADE,
  day_utc             date NOT NULL,
  phase               text NOT NULL CHECK (phase IN ('PREPAY','PAID')),
  season_code         varchar(32) NULL,
  turns               integer NOT NULL DEFAULT 0 CHECK (turns >= 0),
  reserved_usd_micros bigint NOT NULL DEFAULT 0 CHECK (reserved_usd_micros >= 0),
  spent_usd_micros    bigint NOT NULL DEFAULT 0 CHECK (spent_usd_micros >= 0),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_counselor_usage_season CHECK ((phase = 'PAID') = (season_code IS NOT NULL)),
  CONSTRAINT uq_counselor_usage UNIQUE NULLS NOT DISTINCT (applicant_id, day_utc, phase, season_code)
);

CREATE TABLE econ.breaker_state (
  breaker_id          text PRIMARY KEY CHECK (breaker_id IN ('CB-01','CB-02','CB-03','CB-04','CB-05','CB-06','COUNSELOR_DAILY')),
  state               text NOT NULL DEFAULT 'GREEN' CHECK (state IN ('GREEN','YELLOW','RED')),
  metrics_json        jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(metrics_json) = 'object'),
  last_evaluated_at   timestamptz NULL,
  tripped_at          timestamptz NULL,
  cleared_by_admin_id uuid NULL REFERENCES ops.admin_user(id),
  cleared_at          timestamptz NULL,
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_breaker_tripped CHECK (state = 'GREEN' OR tripped_at IS NOT NULL)
);
INSERT INTO econ.breaker_state (breaker_id) VALUES ('CB-01'),('CB-02'),('CB-03'),('CB-04'),('CB-05'),('CB-06'),('COUNSELOR_DAILY');

CREATE TABLE econ.breaker_event (
  id            bigserial PRIMARY KEY,
  breaker_id    text NOT NULL REFERENCES econ.breaker_state(breaker_id),
  from_state    text NOT NULL, to_state text NOT NULL,
  metrics_json  jsonb NOT NULL,
  actor         text NOT NULL CHECK (actor IN ('WF15','ADMIN')),
  admin_user_id uuid NULL REFERENCES ops.admin_user(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_breaker_event_actor CHECK ((actor = 'ADMIN') = (admin_user_id IS NOT NULL))
);

CREATE TABLE econ.channel_spend_daily (               -- CB-03 input (F-27)
  day                 date NOT NULL,
  channel             text NOT NULL CHECK (channel ~ '^[a-z][a-z0-9_]{1,31}$'),
  utm_source          varchar(64) NOT NULL CHECK (utm_source ~ '^[a-z0-9_.-]{1,64}$'),
  spend_usd_micros    bigint NOT NULL CHECK (spend_usd_micros >= 0),
  entered_by_admin_id uuid NOT NULL REFERENCES ops.admin_user(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (day, channel, utm_source)
);

CREATE FUNCTION econ.breaker_flags(p_breaker text) RETURNS text[] LANGUAGE sql IMMUTABLE
  SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE p_breaker
    WHEN 'CB-01' THEN ARRAY['cold_utm_chat_first'] WHEN 'CB-03' THEN ARRAY['retarget_only_30pct']
    WHEN 'CB-05' THEN ARRAY['market_block_az','market_block_ua','market_block_kz','market_block_ge','market_block_uz']
    WHEN 'CB-06' THEN ARRAY['scale_pause'] ELSE ARRAY[]::text[] END $$;

-- Breakers: the core worker (app_core) may only RAISE a state and only TRIP the flags mapped to that breaker; it never clears.
CREATE FUNCTION econ.record_breaker_evaluation(p_breaker text, p_state text, p_metrics jsonb, p_trip_flags text[])
  RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, econ, ops, pg_temp AS $$
DECLARE v_cur econ.breaker_state%ROWTYPE; v_new text; v_allowed text[];
BEGIN
  v_allowed := econ.breaker_flags(p_breaker);
  IF p_state NOT IN ('GREEN','YELLOW','RED') OR NOT (coalesce(p_trip_flags, '{}') <@ v_allowed)
     OR (p_state <> 'RED' AND cardinality(coalesce(p_trip_flags, '{}')) > 0) THEN
    RAISE EXCEPTION 'BREAKER_EVALUATION_INVALID' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_cur FROM econ.breaker_state WHERE breaker_id = p_breaker FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'BREAKER_UNKNOWN' USING ERRCODE = '22023'; END IF;
  -- RED is sticky (human clear only); YELLOW may auto-return to GREEN
  v_new := CASE WHEN v_cur.state = 'RED' THEN 'RED' ELSE p_state END;
  UPDATE econ.breaker_state SET state = v_new, metrics_json = p_metrics, last_evaluated_at = now(), updated_at = now(),
         tripped_at = CASE WHEN v_new = 'GREEN' THEN NULL WHEN v_cur.state = 'GREEN' THEN now() ELSE tripped_at END
   WHERE breaker_id = p_breaker;
  IF v_new IS DISTINCT FROM v_cur.state THEN
    INSERT INTO econ.breaker_event (breaker_id, from_state, to_state, metrics_json, actor) VALUES (p_breaker, v_cur.state, v_new, p_metrics, 'WF15');
  END IF;
  UPDATE ops.system_feature_flag SET enabled = true, source = 'BREAKER', updated_at = now()
   WHERE flag_key = ANY (coalesce(p_trip_flags, '{}')) AND NOT enabled;
  RETURN v_new;
END $$;
CREATE FUNCTION econ.clear_breaker(p_breaker text, p_admin_user_id uuid) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, econ, ops, pg_temp AS $$
DECLARE v_from text;
BEGIN
  SELECT state INTO v_from FROM econ.breaker_state WHERE breaker_id = p_breaker FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'BREAKER_UNKNOWN' USING ERRCODE = '22023'; END IF;
  UPDATE econ.breaker_state SET state = 'GREEN', tripped_at = NULL, cleared_by_admin_id = p_admin_user_id,
         cleared_at = now(), updated_at = now() WHERE breaker_id = p_breaker;
  INSERT INTO econ.breaker_event (breaker_id, from_state, to_state, metrics_json, actor, admin_user_id)
  VALUES (p_breaker, v_from, 'GREEN', '{}'::jsonb, 'ADMIN', p_admin_user_id);
  -- only flags this breaker tripped; a flag an admin set by hand stays as the admin left it
  UPDATE ops.system_feature_flag SET enabled = false, source = 'ADMIN', updated_by_admin_id = p_admin_user_id,
         reason = 'breaker cleared ' || p_breaker, updated_at = now()
   WHERE flag_key = ANY (econ.breaker_flags(p_breaker)) AND source = 'BREAKER';
END $$;

-- G. Additive changes to existing schemas ---------------------------------------------------------------------------
-- G1. F-06 Scenario A PROMO_CREDIT restoration: bound, capped, linked, excluded from the season sum
ALTER TABLE commerce.credit_ledger ADD COLUMN origin_root_id uuid NULL REFERENCES commerce.credit_ledger(id);
ALTER TABLE commerce.credit_ledger ADD CONSTRAINT chk_credit_origin_root_only_restoration CHECK (origin_root_id IS NULL
  OR (root_id = id AND credit_type = 'PROMO_CREDIT' AND reason_code IN ('SCENARIO_A','SCENARIO_D') AND order_item_id IS NOT NULL));
CREATE INDEX ix_credit_ledger_restoration_item ON commerce.credit_ledger (order_item_id)
  WHERE credit_type = 'PROMO_CREDIT' AND reason_code IN ('SCENARIO_A','SCENARIO_D') AND root_id = id;

CREATE OR REPLACE FUNCTION commerce.credit_before_insert_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, commerce, pg_temp AS $$
DECLARE
  v_parent commerce.credit_ledger%ROWTYPE;
  v_root   commerce.credit_ledger%ROWTYPE;
  v_origin commerce.credit_ledger%ROWTYPE;
  v_item   commerce.order_item%ROWTYPE;
  v_owner  uuid;
  v_lineage uuid[];
  v_season_sum bigint;
  v_restored bigint;
  v_consumed bigint;
  v_order_restored bigint;
  v_origin_max timestamptz;
BEGIN
  IF NEW.root_id = NEW.id THEN
    IF NEW.credit_type = 'PROMO_CREDIT' AND NEW.reason_code IN ('SCENARIO_A','SCENARIO_D') THEN
      IF NEW.order_item_id IS NULL OR NEW.origin_root_id IS NULL THEN
        RAISE EXCEPTION 'PROMO_RESTORATION_UNBOUND' USING ERRCODE = '23514';
      END IF;
      SELECT * INTO v_item FROM commerce.order_item WHERE id = NEW.order_item_id FOR UPDATE;
      IF NOT FOUND THEN RAISE EXCEPTION 'PROMO_RESTORATION_ITEM_NOT_FOUND' USING ERRCODE = '23503'; END IF;
      IF v_item.item_status NOT IN ('CREDITED_INELIGIBLE','REFUND_PENDING','REFUNDED') THEN
        RAISE EXCEPTION 'PROMO_RESTORATION_ITEM_NOT_SCENARIO' USING ERRCODE = '23514';
      END IF;
      SELECT o.applicant_id INTO v_owner FROM commerce."order" o WHERE o.id = v_item.order_id;
      IF v_owner IS DISTINCT FROM NEW.applicant_id OR (NEW.order_id IS NOT NULL AND NEW.order_id <> v_item.order_id) THEN
        RAISE EXCEPTION 'CREDIT_LINEAGE_MISMATCH' USING ERRCODE = '23514';
      END IF;
      NEW.order_id := v_item.order_id;
      SELECT array_agg(DISTINCT x) INTO v_lineage FROM (
        SELECT v_item.order_id AS x
        UNION SELECT (l->>'order_id')::uuid FROM jsonb_array_elements(v_item.source_payment_legs_json) l
         WHERE l->>'order_id' IS NOT NULL) s;
      SELECT * INTO v_origin FROM commerce.credit_ledger
       WHERE id = NEW.origin_root_id AND root_id = id AND credit_type = 'PROMO_CREDIT' AND applicant_id = NEW.applicant_id;
      IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM commerce.credit_ledger c
            WHERE c.root_id = v_origin.id AND c.status = 'CONSUMED' AND c.order_id = ANY (v_lineage)) THEN
        RAISE EXCEPTION 'PROMO_RESTORATION_ORIGIN_NOT_CONSUMED' USING ERRCODE = '23514';
      END IF;
      SELECT coalesce(sum(amount_eur_cents), 0) INTO v_restored FROM commerce.credit_ledger
       WHERE order_item_id = NEW.order_item_id AND credit_type = 'PROMO_CREDIT' AND root_id = id
         AND reason_code IN ('SCENARIO_A','SCENARIO_D');
      IF v_restored + NEW.amount_eur_cents > v_item.promo_credit_backed_eur_cents THEN
        RAISE EXCEPTION 'PROMO_RESTORATION_EXCEEDS_CONSUMED' USING ERRCODE = '23514';
      END IF;
      SELECT coalesce(sum(amount_eur_cents), 0) INTO v_consumed FROM commerce.credit_ledger
       WHERE credit_type = 'PROMO_CREDIT' AND status = 'CONSUMED' AND order_id = ANY (v_lineage);
      SELECT coalesce(sum(r.amount_eur_cents), 0) INTO v_order_restored FROM commerce.credit_ledger r
       WHERE r.credit_type = 'PROMO_CREDIT' AND r.root_id = r.id AND r.reason_code IN ('SCENARIO_A','SCENARIO_D')
         AND r.order_id = ANY (v_lineage);
      IF v_order_restored + NEW.amount_eur_cents > v_consumed THEN
        RAISE EXCEPTION 'PROMO_RESTORATION_EXCEEDS_CONSUMED' USING ERRCODE = '23514';
      END IF;
      SELECT max(r.expires_at) INTO v_origin_max FROM commerce.credit_ledger r
       WHERE r.root_id = r.id AND r.credit_type = 'PROMO_CREDIT' AND r.applicant_id = NEW.applicant_id
         AND EXISTS (SELECT 1 FROM commerce.credit_ledger c WHERE c.root_id = r.id AND c.status = 'CONSUMED' AND c.order_id = ANY (v_lineage));
      -- Finance 1(a): GREATEST(lineage max promo expiry, now()+45d), capped at THIS origin root's expiry + 45d.
      -- A cap already in the past inserts the row expired (human 2026-12-08); CREDIT_EXPIRY fires at once.
      NEW.expires_at := LEAST(GREATEST(v_origin_max, NEW.created_at + INTERVAL '45 days'), v_origin.expires_at + INTERVAL '45 days');
      RETURN NEW;                                   -- restorations are excluded from the €150 season cap
    END IF;
    IF NEW.origin_root_id IS NOT NULL THEN RAISE EXCEPTION 'ORIGIN_ROOT_ONLY_ON_RESTORATION' USING ERRCODE = '23514'; END IF;
    NEW.expires_at := NEW.created_at + INTERVAL '12 months';
    IF NEW.credit_type = 'PROMO_CREDIT' THEN
      SELECT coalesce(sum(amount_eur_cents), 0) INTO v_season_sum
        FROM commerce.credit_ledger
       WHERE applicant_id = NEW.applicant_id AND season_code = NEW.season_code
         AND credit_type = 'PROMO_CREDIT' AND root_id = id
         AND reason_code NOT IN ('SCENARIO_A','SCENARIO_D');   -- every such root is bound (branch above)
      IF v_season_sum + NEW.amount_eur_cents > 15000 THEN
        RAISE EXCEPTION 'PROMO_SEASON_CAP_EXCEEDED' USING ERRCODE = '23514';
      END IF;
    END IF;
  ELSE
    -- non-root branch: VERBATIM from schema.sql:230-251 (unchanged)
    SELECT * INTO v_parent FROM commerce.credit_ledger WHERE id = coalesce(NEW.supersedes_id, NEW.split_from_id) FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'CREDIT_PARENT_NOT_FOUND' USING ERRCODE = '23503'; END IF;
    IF v_parent.status IN ('CONSUMED','EXPIRED','CLAWED_BACK') THEN RAISE EXCEPTION 'CREDIT_TERMINAL_STATE' USING ERRCODE = '23514'; END IF;
    IF NEW.root_id <> v_parent.root_id OR NEW.applicant_id <> v_parent.applicant_id
       OR NEW.credit_type <> v_parent.credit_type OR NEW.season_code <> v_parent.season_code THEN
      RAISE EXCEPTION 'CREDIT_LINEAGE_MISMATCH' USING ERRCODE = '23514';
    END IF;
    IF v_parent.status = 'RESERVED' AND NEW.status = 'AVAILABLE' AND NEW.reason_code = 'RESERVATION_RELEASED'
       AND NEW.expires_at > v_parent.expires_at THEN
      SELECT * INTO v_root FROM commerce.credit_ledger WHERE id = NEW.root_id;
      NEW.expires_at := LEAST(NEW.expires_at, v_root.expires_at + INTERVAL '45 days');
    ELSE
      NEW.expires_at := v_parent.expires_at;
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION commerce.credit_restore_promo(p_id uuid, p_order_item_id uuid, p_origin_root_id uuid,
    p_amount_eur_cents bigint, p_reason_code text) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, commerce, pg_temp AS $$
DECLARE v_app uuid; v_season varchar(32); v_order uuid;
BEGIN
  IF p_reason_code NOT IN ('SCENARIO_A','SCENARIO_D') THEN RAISE EXCEPTION 'PROMO_RESTORATION_REASON' USING ERRCODE = '22023'; END IF;
  SELECT o.applicant_id, o.season_code, o.id INTO v_app, v_season, v_order
    FROM commerce.order_item i JOIN commerce."order" o ON o.id = i.order_id WHERE i.id = p_order_item_id;
  INSERT INTO commerce.credit_ledger (id, applicant_id, credit_type, status, amount_eur_cents, root_id, season_code,
                                      reason_code, order_id, order_item_id, origin_root_id)
  VALUES (p_id, v_app, 'PROMO_CREDIT', 'AVAILABLE', p_amount_eur_cents, p_id, v_season, p_reason_code, v_order,
          p_order_item_id, p_origin_root_id);
  RETURN p_id;
END $$;

-- G2. F-03 frozen material-change BASELINE per item (captured from the quote at order creation; NULL = legacy)
ALTER TABLE commerce.order_item
  ADD COLUMN baseline_tuition_annual_eur integer NULL CHECK (baseline_tuition_annual_eur IS NULL OR baseline_tuition_annual_eur >= 0),
  ADD COLUMN baseline_instruction_language char(2) NULL CHECK (baseline_instruction_language IS NULL OR baseline_instruction_language ~ '^[a-z]{2}$'),
  ADD COLUMN baseline_annual_budget_eur integer NULL CHECK (baseline_annual_budget_eur IS NULL OR baseline_annual_budget_eur >= 0),
  ADD COLUMN baseline_spec_version integer NULL CHECK (baseline_spec_version IS NULL OR baseline_spec_version >= 1),
  ADD CONSTRAINT chk_order_item_baseline_all_or_none CHECK (
    (baseline_tuition_annual_eur IS NULL) = (baseline_instruction_language IS NULL)
    AND (baseline_tuition_annual_eur IS NULL) = (baseline_annual_budget_eur IS NULL)
    AND (baseline_tuition_annual_eur IS NULL) = (baseline_spec_version IS NULL));
CREATE FUNCTION commerce.freeze_order_item_baseline() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, commerce, pg_temp AS $$
BEGIN
  IF OLD.baseline_spec_version IS NOT NULL AND (NEW.baseline_tuition_annual_eur, NEW.baseline_instruction_language,
       NEW.baseline_annual_budget_eur, NEW.baseline_spec_version) IS DISTINCT FROM (OLD.baseline_tuition_annual_eur,
       OLD.baseline_instruction_language, OLD.baseline_annual_budget_eur, OLD.baseline_spec_version) THEN
    RAISE EXCEPTION 'ORDER_ITEM_BASELINE_IMMUTABLE' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_order_item_baseline_frozen BEFORE UPDATE ON commerce.order_item
  FOR EACH ROW EXECUTE FUNCTION commerce.freeze_order_item_baseline();

-- G3. CB-02 input (F-27): first-attempt card outcomes from the Stripe webhook handler
CREATE TABLE commerce.payment_attempt_log (
  id               uuid PRIMARY KEY,
  order_id         uuid NOT NULL REFERENCES commerce."order"(id),
  attempt_seq      smallint NOT NULL CHECK (attempt_seq >= 1),
  outcome          text NOT NULL CHECK (outcome IN ('SUCCEEDED','FAILED')),
  card_bin_country char(2) NULL CHECK (card_bin_country IS NULL OR card_bin_country ~ '^[A-Z]{2}$'),
  card_bin6        char(6) NULL CHECK (card_bin6 IS NULL OR card_bin6 ~ '^[0-9]{6}$'),
  decline_code     text NULL CHECK (decline_code IS NULL OR decline_code ~ '^[a-z_]{2,64}$'),
  stripe_event_id  text NOT NULL UNIQUE,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_payment_attempt UNIQUE (order_id, attempt_seq)
);
CREATE INDEX ix_payment_attempt_created ON commerce.payment_attempt_log (created_at) WHERE attempt_seq = 1;

-- G4. intake tombstone: lifetime pre-pay counselor spend survives U-2 (F-14)
ALTER TABLE intake.quota_tombstone ADD COLUMN counselor_prepay_usd_micros bigint NOT NULL DEFAULT 0
  CHECK (counselor_prepay_usd_micros >= 0);
CREATE OR REPLACE FUNCTION identity.snapshot_quota_tombstone_before_delete() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, identity, intake, econ, pg_temp AS $$
DECLARE
  v_calls smallint := 0; v_secs integer := 0; v_retry boolean := false; v_ban timestamptz := NULL;
  v_exp timestamptz := now() + INTERVAL '180 days';
  v_own bigint := 0; v_base bigint := 0;
BEGIN
  SELECT coalesce(q.calls_used, 0), coalesce(q.seconds_used, 0), coalesce(q.retry_used, false), q.abuse_banned_at
    INTO v_calls, v_secs, v_retry, v_ban FROM intake.voice_quota q WHERE q.applicant_id = OLD.id;
  SELECT coalesce(sum(u.spent_usd_micros + u.reserved_usd_micros), 0) INTO v_own
    FROM econ.counselor_usage u WHERE u.applicant_id = OLD.id AND u.phase = 'PREPAY';
  SELECT coalesce(max(t.counselor_prepay_usd_micros), 0) INTO v_base FROM intake.quota_tombstone t
   WHERE t.expires_at > now() AND ((t.signal_kind = 'ANCHOR' AND t.signal_hmac = OLD.identity_anchor_hmac)
                                OR (t.signal_kind = 'EMAIL'  AND t.signal_hmac = OLD.email_canonical_hmac));
  IF v_calls > 0 OR v_secs > 0 OR v_retry OR v_ban IS NOT NULL OR v_own > 0 THEN
    INSERT INTO intake.quota_tombstone (signal_kind, signal_hmac, calls_used, seconds_used, retry_used, abuse_banned_at,
                                        counselor_prepay_usd_micros, expires_at, updated_at)
    VALUES ('ANCHOR', OLD.identity_anchor_hmac, v_calls, v_secs, v_retry, v_ban, v_base + v_own, v_exp, now()),
           ('EMAIL',  OLD.email_canonical_hmac, v_calls, v_secs, v_retry, v_ban, v_base + v_own, v_exp, now())
    ON CONFLICT (signal_kind, signal_hmac) DO UPDATE SET
      calls_used      = GREATEST(intake.quota_tombstone.calls_used, EXCLUDED.calls_used),
      seconds_used    = GREATEST(intake.quota_tombstone.seconds_used, EXCLUDED.seconds_used),
      retry_used      = intake.quota_tombstone.retry_used OR EXCLUDED.retry_used,
      abuse_banned_at = coalesce(intake.quota_tombstone.abuse_banned_at, EXCLUDED.abuse_banned_at),
      counselor_prepay_usd_micros = GREATEST(intake.quota_tombstone.counselor_prepay_usd_micros, EXCLUDED.counselor_prepay_usd_micros),
      expires_at      = GREATEST(intake.quota_tombstone.expires_at, EXCLUDED.expires_at),
      updated_at      = now();
  END IF;
  RETURN OLD;
END $$;

-- G5. apps (backfills before constraints)
ALTER TABLE apps.checklist_item
  ADD COLUMN waiver_reason text NULL CHECK (waiver_reason IS NULL OR waiver_reason ~ '^[A-Z_]{3,64}$'),
  ADD COLUMN waived_by_admin_id uuid NULL REFERENCES ops.admin_user(id),
  ADD COLUMN waived_at timestamptz NULL;
UPDATE apps.checklist_item SET waived_at = updated_at, waiver_reason = 'LEGACY_BACKFILL'
 WHERE status = 'WAIVED' AND waived_at IS NULL;
ALTER TABLE apps.checklist_item
  ADD CONSTRAINT chk_checklist_waiver_shape CHECK ((status = 'WAIVED') = (waived_at IS NOT NULL AND waiver_reason IS NOT NULL));
ALTER TABLE apps.application
  ADD COLUMN ready_notified_at timestamptz NULL,
  ADD COLUMN closed_at timestamptz NULL,
  ADD COLUMN handed_over_at timestamptz NULL;
UPDATE apps.application SET handed_over_at = updated_at WHERE status = 'HANDED_OVER' AND handed_over_at IS NULL;
UPDATE apps.application SET closed_at = updated_at
 WHERE status IN ('SWAPPED_CLOSED','CANCELLED_INELIGIBLE','EXPIRED_MISSED_DEADLINE') AND closed_at IS NULL;
ALTER TABLE apps.application
  ADD CONSTRAINT chk_application_handed_over_at CHECK ((status = 'HANDED_OVER') = (handed_over_at IS NOT NULL));
CREATE FUNCTION apps.stamp_application_closed_at() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, apps, pg_temp AS $$
BEGIN
  IF NEW.status IN ('SWAPPED_CLOSED','CANCELLED_INELIGIBLE','EXPIRED_MISSED_DEADLINE')
     AND OLD.status IS DISTINCT FROM NEW.status AND NEW.closed_at IS NULL THEN
    NEW.closed_at := now();
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_application_closed_at BEFORE UPDATE OF status ON apps.application
  FOR EACH ROW EXECUTE FUNCTION apps.stamp_application_closed_at();
ALTER TABLE apps.due_timer DROP CONSTRAINT due_timer_kind_check;
ALTER TABLE apps.due_timer ADD CONSTRAINT due_timer_kind_check CHECK (kind IN ('COMMERCE_DRIVE','ORDER_PAYMENT_WINDOW',
  'PARENT_LINK_EXPIRY','REWARD_VEST_72H','SCENARIO_A_REMINDER_48H','CREDIT_EXPIRY','DISPUTE_REVIEW_20H','PORTAL_CHECK_7D',
  'DEADLINE_14D','DEADLINE_72H','APP_DEADLINE','BLUEPRINT_CONSOLIDATE_3M',
  'VOICE_SESSION_TIMEOUT','SCENARIO_A_AUTO_RESOLVE_14D','VAULT_PURGE_WARNING_7D','VAULT_PURGE_DUE',
  'BLUEPRINT_COLD_ESCALATE','HANDOVER_EXPORT_EXPIRE'));

-- G6. vault: Stage 8 exports (F-16); purge clock in whole seconds (H-01)
CREATE TABLE vault.handover_export (
  id           uuid PRIMARY KEY,
  applicant_id uuid NOT NULL REFERENCES identity.applicant(id) ON DELETE CASCADE,
  export_blob  text NOT NULL UNIQUE CHECK (export_blob ~ '^export/[0-9a-f-]{36}/[a-z0-9._-]{1,128}$'),
  size_bytes   bigint NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 157286400),          -- 150 MiB
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  CONSTRAINT chk_handover_export_ttl CHECK (expires_at > created_at AND expires_at <= created_at + INTERVAL '24 hours')  -- HUMAN-1
);
CREATE INDEX ix_handover_export_applicant ON vault.handover_export (applicant_id, created_at DESC);
CREATE INDEX ix_handover_export_expiry ON vault.handover_export (expires_at);
ALTER TABLE vault.blob_erasure_queue DROP CONSTRAINT blob_erasure_queue_bucket_check;
ALTER TABLE vault.blob_erasure_queue DROP CONSTRAINT blob_erasure_queue_object_key_check;
ALTER TABLE vault.blob_erasure_queue ADD CONSTRAINT blob_erasure_queue_bucket_key_check CHECK (
     (bucket IN ('quarantine','clean-vault') AND object_key ~ '^doc/[0-9a-f-]{36}/')
  OR (bucket = 'exports' AND object_key ~ '^export/[0-9a-f-]{36}/'));
CREATE FUNCTION vault.enqueue_export_erasure() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, vault, pg_temp AS $$
BEGIN
  INSERT INTO vault.blob_erasure_queue (bucket, object_key, not_before) VALUES ('exports', OLD.export_blob, now())
  ON CONFLICT (bucket, object_key) DO NOTHING;
  RETURN NULL;
END $$;
CREATE TRIGGER trg_handover_export_erase AFTER DELETE ON vault.handover_export
  FOR EACH ROW EXECUTE FUNCTION vault.enqueue_export_erasure();
UPDATE vault.document SET purge_after = date_trunc('second', purge_after)
 WHERE purge_after IS NOT NULL AND purge_after <> date_trunc('second', purge_after);
ALTER TABLE vault.document ADD CONSTRAINT chk_document_purge_after_whole_second
  CHECK (purge_after IS NULL OR purge_after = date_trunc('second', purge_after));

-- G7. identity (D-1; backfill before the Telegram constraint)
ALTER TABLE identity.applicant
  ADD COLUMN telegram_linked_at timestamptz NULL,
  ADD COLUMN analytics_opt_out boolean NOT NULL DEFAULT false,
  DROP COLUMN human_takeover_active;
UPDATE identity.applicant SET telegram_linked_at = now() WHERE telegram_chat_id IS NOT NULL AND telegram_linked_at IS NULL;
ALTER TABLE identity.applicant ADD CONSTRAINT chk_applicant_tg_linked CHECK ((telegram_chat_id IS NULL) = (telegram_linked_at IS NULL));
CREATE INDEX ix_consent_record_latest ON identity.consent_record (applicant_id, consent_kind, created_at DESC);

-- G8. wiki
ALTER TABLE wiki.university ADD COLUMN display_names_json jsonb NOT NULL DEFAULT '{}'::jsonb
  CHECK (jsonb_typeof(display_names_json) = 'object' AND (display_names_json - ARRAY['az','ru','en']) = '{}'::jsonb);
ALTER TABLE wiki.node_revision DROP CONSTRAINT node_revision_quarantine_reason_code_check;
ALTER TABLE wiki.node_revision ADD CONSTRAINT node_revision_quarantine_reason_code_check CHECK (quarantine_reason_code IS NULL
  OR quarantine_reason_code IN ('QUOTE_MISSING','ENTAILMENT_FAILED','VERIFIER_DISCREPANCY','SCORE_BELOW_THRESHOLD','WRONG_SEASON',
     'EU_VS_NONEU_MISMATCH','LOCK_CONFLICT','MANUAL_QUARANTINE','OTHER','CB04_REFUND_SIGNAL'));

-- H. F-01 curator inbox (apps, core/ops-api INSERT) + curator outcomes (wiki, curator INSERT)
CREATE TABLE apps.wiki_curator_request (
  id                       uuid PRIMARY KEY,
  kind                     text NOT NULL CHECK (kind IN ('QUARANTINE_URGENT','HUMAN_EDIT','UNQUARANTINE','SCHEMA_DECISION','DISPLAY_NAMES_EDIT')),
  source                   text NOT NULL CHECK (source IN ('CB04_BREAKER','BACKOFFICE')),
  layer                    text NULL CHECK (layer IS NULL OR layer IN ('COUNTRY','CITY','ORIGIN_EQUIVALENCY','UNIVERSITY','HOUSING','PROGRAM_SPEC')),
  node_key                 text NULL CHECK (node_key IS NULL OR char_length(node_key) <= 200),
  season                   text NULL,
  expected_version         integer NULL CHECK (expected_version IS NULL OR expected_version >= 1),
  payload_json             jsonb NOT NULL CHECK (jsonb_typeof(payload_json) = 'object'),
  payload_sha256           char(64) NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),   -- sha256(JCS(payload_json))
  reason                   text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 3 AND 500),
  requested_by_admin_id    uuid NULL REFERENCES ops.admin_user(id),
  step_up_challenge_sha256 char(64) NULL UNIQUE,
  step_up_assertion_json   jsonb NULL,                -- full WebAuthn AuthenticationResponseJSON (no PII)
  credential_id            bytea NULL,
  asserted_sign_count      bigint NULL CHECK (asserted_sign_count IS NULL OR asserted_sign_count >= 0),
  dedupe_key               text NOT NULL UNIQUE CHECK (char_length(dedupe_key) <= 200),
  created_at               timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_wcr_source CHECK ((source = 'CB04_BREAKER') = (requested_by_admin_id IS NULL)
                                   AND (source <> 'CB04_BREAKER' OR kind = 'QUARANTINE_URGENT')),
  CONSTRAINT chk_wcr_step_up CHECK (source = 'CB04_BREAKER' OR (step_up_challenge_sha256 IS NOT NULL
        AND step_up_assertion_json IS NOT NULL AND credential_id IS NOT NULL AND asserted_sign_count IS NOT NULL)),
  CONSTRAINT chk_wcr_node CHECK (kind = 'SCHEMA_DECISION' OR (layer IS NOT NULL AND node_key IS NOT NULL)),
  CONSTRAINT chk_wcr_payload_binds_columns CHECK (
        (payload_json -> 'kind')             = to_jsonb(kind)
    AND (payload_json -> 'layer')            IS NOT DISTINCT FROM to_jsonb(layer)
    AND (payload_json -> 'node_key')         IS NOT DISTINCT FROM to_jsonb(node_key)
    AND (payload_json -> 'season')           IS NOT DISTINCT FROM to_jsonb(season)
    AND (payload_json -> 'expected_version') IS NOT DISTINCT FROM to_jsonb(expected_version))
);
CREATE INDEX ix_wcr_inbox ON apps.wiki_curator_request ((kind = 'QUARANTINE_URGENT') DESC, created_at, id);

CREATE TABLE wiki.curator_request_outcome (
  request_id       uuid PRIMARY KEY,                  -- = apps.wiki_curator_request.id (no cross-writer FK)
  outcome          text NOT NULL CHECK (outcome IN ('APPLIED','NOOP_ALREADY','REJECTED_STEP_UP','REJECTED_STALE_VERSION',
                                                     'REJECTED_INVALID','REJECTED_ROLE')),
  node_revision_id uuid NULL,
  receipt_id       uuid NULL,
  detail_code      text NULL CHECK (detail_code IS NULL OR detail_code ~ '^[A-Z0-9_]{2,64}$'),
  decided_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE wiki.human_edit_receipt (
  id                       uuid PRIMARY KEY,
  request_id               uuid NOT NULL UNIQUE,
  admin_user_id            uuid NOT NULL,
  admin_role               text NOT NULL CHECK (admin_role IN ('SUPER_ADMIN','OPS_MANAGER','WIKI_EDITOR')),
  action                   text NOT NULL CHECK (action IN ('FIELD_EDIT','UNQUARANTINE','MANUAL_QUARANTINE','DISPLAY_NAMES','SCHEMA_DECISION')),
  layer                    text NULL, node_key text NULL, season text NULL,
  field_path               text NULL CHECK (field_path IS NULL OR field_path ~ '^[a-z][a-z0-9_]*(\.[a-z0-9_]+)*$'),
  before_json              jsonb NULL,
  after_json               jsonb NULL,
  lock_applied             boolean NOT NULL DEFAULT false,
  source_url               text NULL CHECK (source_url IS NULL OR source_url ~ '^https://[^/@\s]+(/\S*)?$'),
  verbatim_quote           text NULL CHECK (verbatim_quote IS NULL OR char_length(verbatim_quote) BETWEEN 1 AND 2000),
  reason                   text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 3 AND 500),
  step_up_challenge_sha256 char(64) NOT NULL UNIQUE,
  credential_id            bytea NOT NULL,
  asserted_sign_count      bigint NOT NULL,
  payload_sha256           char(64) NOT NULL,
  node_revision_id         uuid NULL,
  created_at               timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_receipt_edit_cited CHECK (action <> 'FIELD_EDIT' OR (field_path IS NOT NULL AND source_url IS NOT NULL
                                           AND verbatim_quote IS NOT NULL AND node_revision_id IS NOT NULL))
);
CREATE FUNCTION wiki.forbid_receipt_mutation() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, wiki, pg_temp AS $$
BEGIN RAISE EXCEPTION 'WIKI_RECEIPT_APPEND_ONLY' USING ERRCODE = '42501'; END $$;
CREATE TRIGGER trg_human_edit_receipt_immutable BEFORE UPDATE OR DELETE ON wiki.human_edit_receipt
  FOR EACH ROW EXECUTE FUNCTION wiki.forbid_receipt_mutation();
CREATE TRIGGER trg_human_edit_receipt_no_trunc BEFORE TRUNCATE ON wiki.human_edit_receipt
  FOR EACH STATEMENT EXECUTE FUNCTION wiki.forbid_receipt_mutation();
CREATE TRIGGER trg_curator_outcome_immutable BEFORE UPDATE OR DELETE ON wiki.curator_request_outcome
  FOR EACH ROW EXECUTE FUNCTION wiki.forbid_receipt_mutation();

CREATE TABLE wiki.schema_candidate (
  id                  uuid PRIMARY KEY,
  layer               text NOT NULL CHECK (layer IN ('COUNTRY','CITY','ORIGIN_EQUIVALENCY','UNIVERSITY','HOUSING','PROGRAM_SPEC')),
  field_path          text NOT NULL CHECK (field_path ~ '^[a-z][a-z0-9_]*(\.[a-z0-9_]+)*$'),
  proposed_type       text NOT NULL CHECK (proposed_type IN ('STRING','NUMBER','BOOLEAN','DATE','ENUM','MONEY_EUR_CENTS','URL')),
  proposed_enum_json  jsonb NULL,
  evidence_json       jsonb NOT NULL CHECK (jsonb_typeof(evidence_json) = 'array' AND jsonb_array_length(evidence_json) >= 1),
  occurrences         integer NOT NULL DEFAULT 1 CHECK (occurrences >= 1),
  status              text NOT NULL DEFAULT 'PROPOSED' CHECK (status IN ('PROPOSED','ACCEPTED','REJECTED','SUPERSEDED')),
  decided_by_admin_id uuid NULL,
  decision_request_id uuid NULL,
  decided_at          timestamptz NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_schema_candidate_decided CHECK ((status IN ('ACCEPTED','REJECTED')) = (decided_at IS NOT NULL AND decision_request_id IS NOT NULL))
);
CREATE UNIQUE INDEX uq_schema_candidate_open ON wiki.schema_candidate (layer, field_path) WHERE status = 'PROPOSED';
-- Human lock: existing per-layer `locked_fields_json` (array) gains entries {"field_path","lock":"HUMAN","receipt_id","locked_at"};
-- the AI pipeline's existing LOCK_CONFLICT path skips them. No new lock table.

-- I. U-2 residue for objects without an FK to identity.applicant (FK-cascaded tables need nothing here)
--    Global tel lock order: analytics_session before user_behavior_event.
CREATE FUNCTION identity.erase_t6_residue_before_delete() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, identity, tel, ops, pg_temp AS $$
BEGIN
  UPDATE tel.analytics_session SET applicant_id = NULL WHERE applicant_id = OLD.id;
  DELETE FROM tel.user_behavior_event WHERE applicant_id = OLD.id;
  DELETE FROM tel.experiment_assignment WHERE subject_kind = 'APPLICANT' AND subject_key = OLD.id;
  DELETE FROM ops.alert_throttle_bucket WHERE scope = 'APPLICANT' AND scope_key = OLD.id::text;
  RETURN OLD;
END $$;
CREATE TRIGGER trg_applicant_t6_erasure BEFORE DELETE ON identity.applicant
  FOR EACH ROW EXECUTE FUNCTION identity.erase_t6_residue_before_delete();

-- J. Grants (REVOKE ALL FROM PUBLIC on every function created/replaced above, then minimum grants)
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ops, tel FROM PUBLIC;
REVOKE ALL ON FUNCTION econ.breaker_flags(text), econ.record_breaker_evaluation(text,text,jsonb,text[]), econ.clear_breaker(text,uuid),
  commerce.credit_restore_promo(uuid,uuid,uuid,bigint,text), commerce.freeze_order_item_baseline(),
  vault.enqueue_export_erasure(), identity.erase_t6_residue_before_delete(), apps.stamp_application_closed_at(),
  wiki.forbid_receipt_mutation() FROM PUBLIC;

GRANT USAGE ON SCHEMA msg TO app_core;
GRANT USAGE ON SCHEMA ops TO app_core, ops_api, wiki_writer;
GRANT USAGE ON SCHEMA tel TO app_core, ops_api, telemetry_writer;
GRANT USAGE ON SCHEMA fb  TO app_core, ops_api, feedback_analyst_ro;
GRANT USAGE ON SCHEMA econ TO ops_api;

-- app_core (public API + core worker)
GRANT SELECT, INSERT, UPDATE ON msg.outbox, msg.delivery_group, msg.conversation_thread TO app_core;
GRANT SELECT, INSERT ON msg.email_suppression, msg.email_webhook_event, msg.conversation_message TO app_core;
GRANT SELECT, INSERT, DELETE ON msg.telegram_update_dedupe TO app_core;
GRANT SELECT, INSERT, DELETE ON msg.vault_upload_deeplink TO app_core;
GRANT UPDATE (consumed_at) ON msg.vault_upload_deeplink TO app_core;
GRANT SELECT ON ops.discrepancy_ticket TO app_core;
GRANT EXECUTE ON FUNCTION ops.raise_ticket(uuid,text,text,text,uuid,uuid,text,timestamptz,jsonb,boolean),
  ops.ticket_mark_alerted(uuid[]), ops.ticket_auto_resolve(text,text) TO app_core;
GRANT SELECT, INSERT, UPDATE, DELETE ON ops.alert_throttle_bucket TO app_core;
GRANT SELECT ON ops.system_feature_flag TO app_core;
GRANT SELECT, INSERT, UPDATE ON econ.counselor_usage TO app_core;
GRANT SELECT ON econ.breaker_state, econ.breaker_event, econ.channel_spend_daily TO app_core;
GRANT EXECUTE ON FUNCTION econ.record_breaker_evaluation(text,text,jsonb,text[]) TO app_core;
GRANT SELECT, INSERT ON tel.experiment_assignment TO app_core;
GRANT SELECT ON tel.product_experiment, tel.funnel_step_snapshot TO app_core;
GRANT EXECUTE ON FUNCTION tel.fn_stitch_session_applicant(uuid,uuid), tel.ensure_monthly_partitions(integer),
  tel.drop_expired_partitions(), tel.refresh_observatory_views(), tel.snapshot_funnel_day(date) TO app_core;
GRANT SELECT, INSERT ON fb.ai_feedback_event, fb.ai_implicit_signal TO app_core;
GRANT UPDATE (alert_dispatched_at) ON fb.ai_feedback_event TO app_core;
GRANT SELECT, INSERT, UPDATE ON fb.feedback_fatigue_state TO app_core;
GRANT SELECT, INSERT, DELETE ON fb.parent_feedback_token TO app_core;
GRANT UPDATE (consumed_at) ON fb.parent_feedback_token TO app_core;
GRANT SELECT, INSERT, DELETE ON vault.handover_export TO app_core;
GRANT SELECT, INSERT ON apps.wiki_curator_request TO app_core;
GRANT SELECT, INSERT ON commerce.payment_attempt_log TO app_core;
GRANT EXECUTE ON FUNCTION commerce.credit_restore_promo(uuid,uuid,uuid,bigint,text) TO app_core;

-- ops_api (admin plane only; the ops-api LOGIN additionally inherits app_core, see §M-C F-04)
GRANT SELECT ON ops.admin_user, ops.admin_credential, ops.admin_credential_counter TO ops_api;
GRANT UPDATE (last_login_at) ON ops.admin_user TO ops_api;
GRANT EXECUTE ON FUNCTION ops.fn_advance_credential_counter(bytea,bigint) TO ops_api;
GRANT SELECT, INSERT, DELETE ON ops.admin_webauthn_challenge TO ops_api;
GRANT UPDATE (consumed_at) ON ops.admin_webauthn_challenge TO ops_api;
GRANT SELECT, INSERT ON ops.admin_session TO ops_api;
GRANT UPDATE (last_seen_at, revoked_at) ON ops.admin_session TO ops_api;
GRANT SELECT, INSERT ON ops.admin_audit_log TO ops_api;
GRANT USAGE ON SEQUENCE ops.admin_audit_log_id_seq TO ops_api;
GRANT UPDATE (status, assignee_admin_id, resolution_note, resolved_by_admin_id, resolved_at, updated_at) ON ops.discrepancy_ticket TO ops_api;
GRANT UPDATE (enabled, source, updated_by_admin_id, reason, updated_at) ON ops.system_feature_flag TO ops_api;
GRANT SELECT, INSERT ON ops.break_glass_grant, ops.sibling_card_override TO ops_api;
GRANT UPDATE (revoked_at) ON ops.break_glass_grant TO ops_api;
GRANT EXECUTE ON FUNCTION econ.clear_breaker(text,uuid) TO ops_api;
GRANT SELECT, INSERT, UPDATE ON econ.channel_spend_daily TO ops_api;
GRANT SELECT ON tel.mv_funnel_step_daily, tel.mv_dual_buyer_live, tel.mv_hook_to_revenue, tel.mv_weekly_cohorts,
  tel.funnel_step_snapshot, tel.experiment_assignment TO ops_api;
GRANT SELECT, INSERT ON tel.product_experiment TO ops_api;
GRANT UPDATE (status, traffic_pct, started_at, stopped_at) ON tel.product_experiment TO ops_api;
GRANT SELECT ON fb.ai_feedback_event, fb.ai_implicit_signal, fb.feedback_fatigue_state TO ops_api;
GRANT UPDATE (loop_resolved_at, loop_resolved_by_admin_id) ON fb.ai_feedback_event TO ops_api;

-- wiki-curator (wiki_writer) and wiki_reader
GRANT SELECT (id, role, status) ON ops.admin_user TO wiki_writer;
GRANT SELECT (admin_user_id, credential_id, public_key_cose, revoked_at) ON ops.admin_credential TO wiki_writer;
GRANT SELECT (credential_id, sign_count) ON ops.admin_credential_counter TO wiki_writer;
GRANT SELECT (challenge_sha256, admin_user_id, purpose, action_type, payload_sha256, expires_at, consumed_at)
  ON ops.admin_webauthn_challenge TO wiki_writer;
GRANT SELECT ON apps.wiki_curator_request TO wiki_writer;
GRANT SELECT, INSERT ON wiki.curator_request_outcome, wiki.human_edit_receipt TO wiki_writer;
GRANT SELECT, INSERT, UPDATE ON wiki.schema_candidate TO wiki_writer;
GRANT SELECT ON wiki.curator_request_outcome, wiki.human_edit_receipt, wiki.schema_candidate TO wiki_reader;

-- telemetry / analytics
GRANT INSERT ON tel.analytics_session, tel.user_behavior_event TO telemetry_writer;
GRANT SELECT ON fb.feedback_clustering_source_v TO feedback_analyst_ro;

-- ADR-020 hard privilege wall (explicit; also asserted by db:verify)
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON ops.admin_credential, ops.admin_credential_counter
  FROM PUBLIC, app_core, wiki_writer, wiki_reader, ops_admin, ops_api, telemetry_writer, feedback_analyst_ro;
RESET ROLE;

-- migrate:down
-- No preflight here (TC-18 §5): scripts/db-rollback-preflights.mjs['2026120800017'] refuses first (TC-20 §1.P).
SET LOCAL ROLE migrator;
-- I
DROP TRIGGER trg_applicant_t6_erasure ON identity.applicant;
DROP FUNCTION identity.erase_t6_residue_before_delete();
-- H
DROP TABLE wiki.schema_candidate;
DROP TABLE wiki.human_edit_receipt;
DROP TABLE wiki.curator_request_outcome;
DROP FUNCTION wiki.forbid_receipt_mutation();
DROP TABLE apps.wiki_curator_request;
-- G8
ALTER TABLE wiki.node_revision DROP CONSTRAINT node_revision_quarantine_reason_code_check;
ALTER TABLE wiki.node_revision ADD CONSTRAINT node_revision_quarantine_reason_code_check CHECK (((quarantine_reason_code IS NULL)
  OR (quarantine_reason_code = ANY (ARRAY['QUOTE_MISSING'::text, 'ENTAILMENT_FAILED'::text, 'VERIFIER_DISCREPANCY'::text,
  'SCORE_BELOW_THRESHOLD'::text, 'WRONG_SEASON'::text, 'EU_VS_NONEU_MISMATCH'::text, 'LOCK_CONFLICT'::text,
  'MANUAL_QUARANTINE'::text, 'OTHER'::text]))));
ALTER TABLE wiki.university DROP COLUMN display_names_json;
-- G7
DROP INDEX identity.ix_consent_record_latest;
ALTER TABLE identity.applicant DROP CONSTRAINT chk_applicant_tg_linked, DROP COLUMN analytics_opt_out,
  DROP COLUMN telegram_linked_at, ADD COLUMN human_takeover_active boolean DEFAULT false NOT NULL;
-- G6
ALTER TABLE vault.document DROP CONSTRAINT chk_document_purge_after_whole_second;
DROP TABLE vault.handover_export;
DROP FUNCTION vault.enqueue_export_erasure();
ALTER TABLE vault.blob_erasure_queue DROP CONSTRAINT blob_erasure_queue_bucket_key_check;
ALTER TABLE vault.blob_erasure_queue
  ADD CONSTRAINT blob_erasure_queue_bucket_check CHECK ((bucket = ANY (ARRAY['quarantine'::text, 'clean-vault'::text]))),
  ADD CONSTRAINT blob_erasure_queue_object_key_check CHECK ((object_key ~ '^doc/[0-9a-f-]{36}/'::text));
-- G5
DELETE FROM apps.due_timer WHERE kind IN ('VOICE_SESSION_TIMEOUT','SCENARIO_A_AUTO_RESOLVE_14D','VAULT_PURGE_WARNING_7D',
  'VAULT_PURGE_DUE','BLUEPRINT_COLD_ESCALATE','HANDOVER_EXPORT_EXPIRE');      -- preflight proved none is live
ALTER TABLE apps.due_timer DROP CONSTRAINT due_timer_kind_check;
ALTER TABLE apps.due_timer ADD CONSTRAINT due_timer_kind_check CHECK ((kind = ANY (ARRAY['COMMERCE_DRIVE'::text,
  'ORDER_PAYMENT_WINDOW'::text, 'PARENT_LINK_EXPIRY'::text, 'REWARD_VEST_72H'::text, 'SCENARIO_A_REMINDER_48H'::text,
  'CREDIT_EXPIRY'::text, 'DISPUTE_REVIEW_20H'::text, 'PORTAL_CHECK_7D'::text, 'DEADLINE_14D'::text, 'DEADLINE_72H'::text,
  'APP_DEADLINE'::text, 'BLUEPRINT_CONSOLIDATE_3M'::text])));
DROP TRIGGER trg_application_closed_at ON apps.application;
DROP FUNCTION apps.stamp_application_closed_at();
ALTER TABLE apps.application DROP CONSTRAINT chk_application_handed_over_at, DROP COLUMN handed_over_at,
  DROP COLUMN closed_at, DROP COLUMN ready_notified_at;
ALTER TABLE apps.checklist_item DROP CONSTRAINT chk_checklist_waiver_shape, DROP COLUMN waived_at,
  DROP COLUMN waived_by_admin_id, DROP COLUMN waiver_reason;
-- G4: function body VERBATIM from schema.sql:922-953 @2bef0bd (§1.K(j) proves byte-equality)
CREATE OR REPLACE FUNCTION identity.snapshot_quota_tombstone_before_delete() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'identity', 'intake', 'pg_temp'
    AS $$
DECLARE
  v_calls  smallint := 0;
  v_secs   integer  := 0;
  v_retry  boolean  := false;
  v_ban    timestamptz := NULL;
  v_exp    timestamptz := now() + INTERVAL '180 days';
BEGIN
  SELECT coalesce(q.calls_used, 0), coalesce(q.seconds_used, 0),
         coalesce(q.retry_used, false), q.abuse_banned_at
    INTO v_calls, v_secs, v_retry, v_ban
    FROM intake.voice_quota q
   WHERE q.applicant_id = OLD.id;

  IF v_calls > 0 OR v_secs > 0 OR v_retry OR v_ban IS NOT NULL THEN
    INSERT INTO intake.quota_tombstone (signal_kind, signal_hmac, calls_used, seconds_used, retry_used, abuse_banned_at, expires_at, updated_at)
    VALUES
      ('ANCHOR', OLD.identity_anchor_hmac, v_calls, v_secs, v_retry, v_ban, v_exp, now()),
      ('EMAIL',  OLD.email_canonical_hmac, v_calls, v_secs, v_retry, v_ban, v_exp, now())
    ON CONFLICT (signal_kind, signal_hmac) DO UPDATE SET
      calls_used      = GREATEST(intake.quota_tombstone.calls_used, EXCLUDED.calls_used),
      seconds_used    = GREATEST(intake.quota_tombstone.seconds_used, EXCLUDED.seconds_used),
      retry_used      = intake.quota_tombstone.retry_used OR EXCLUDED.retry_used,
      abuse_banned_at = coalesce(intake.quota_tombstone.abuse_banned_at, EXCLUDED.abuse_banned_at),
      expires_at      = GREATEST(intake.quota_tombstone.expires_at, EXCLUDED.expires_at),
      updated_at      = now();
  END IF;
  RETURN OLD;
END $$;
ALTER TABLE intake.quota_tombstone DROP COLUMN counselor_prepay_usd_micros;
-- G3
DROP TABLE commerce.payment_attempt_log;
-- G2
DROP TRIGGER trg_order_item_baseline_frozen ON commerce.order_item;
DROP FUNCTION commerce.freeze_order_item_baseline();
ALTER TABLE commerce.order_item DROP CONSTRAINT chk_order_item_baseline_all_or_none, DROP COLUMN baseline_spec_version,
  DROP COLUMN baseline_annual_budget_eur, DROP COLUMN baseline_instruction_language, DROP COLUMN baseline_tuition_annual_eur;
-- G1: function body VERBATIM from schema.sql:207-254 @2bef0bd (§1.K(j))
DROP FUNCTION commerce.credit_restore_promo(uuid,uuid,uuid,bigint,text);
CREATE OR REPLACE FUNCTION commerce.credit_before_insert_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'commerce', 'pg_temp'
    AS $$
DECLARE
  v_parent commerce.credit_ledger%ROWTYPE;
  v_root   commerce.credit_ledger%ROWTYPE;
  v_season_sum bigint;
BEGIN
  IF NEW.root_id = NEW.id THEN
    NEW.expires_at := NEW.created_at + INTERVAL '12 months';
    IF NEW.credit_type = 'PROMO_CREDIT' THEN
      SELECT coalesce(sum(amount_eur_cents), 0) INTO v_season_sum
        FROM commerce.credit_ledger
       WHERE applicant_id = NEW.applicant_id
         AND season_code = NEW.season_code
         AND credit_type = 'PROMO_CREDIT'
         AND root_id = id;
      IF v_season_sum + NEW.amount_eur_cents > 15000 THEN
        RAISE EXCEPTION 'PROMO_SEASON_CAP_EXCEEDED' USING ERRCODE = '23514';
      END IF;
    END IF;
  ELSE
    SELECT * INTO v_parent FROM commerce.credit_ledger WHERE id = coalesce(NEW.supersedes_id, NEW.split_from_id) FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'CREDIT_PARENT_NOT_FOUND' USING ERRCODE = '23503';
    END IF;
    IF v_parent.status IN ('CONSUMED','EXPIRED','CLAWED_BACK') THEN
      RAISE EXCEPTION 'CREDIT_TERMINAL_STATE' USING ERRCODE = '23514';
    END IF;
    IF NEW.root_id <> v_parent.root_id
       OR NEW.applicant_id <> v_parent.applicant_id
       OR NEW.credit_type <> v_parent.credit_type
       OR NEW.season_code <> v_parent.season_code THEN
      RAISE EXCEPTION 'CREDIT_LINEAGE_MISMATCH' USING ERRCODE = '23514';
    END IF;
    IF v_parent.status = 'RESERVED'
       AND NEW.status = 'AVAILABLE'
       AND NEW.reason_code = 'RESERVATION_RELEASED'
       AND NEW.expires_at > v_parent.expires_at THEN
      SELECT * INTO v_root FROM commerce.credit_ledger WHERE id = NEW.root_id;
      NEW.expires_at := LEAST(NEW.expires_at, v_root.expires_at + INTERVAL '45 days');
    ELSE
      NEW.expires_at := v_parent.expires_at;
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP INDEX commerce.ix_credit_ledger_restoration_item;
ALTER TABLE commerce.credit_ledger DROP CONSTRAINT chk_credit_origin_root_only_restoration, DROP COLUMN origin_root_id;
-- F
DROP FUNCTION econ.clear_breaker(text,uuid);
DROP FUNCTION econ.record_breaker_evaluation(text,text,jsonb,text[]);
DROP FUNCTION econ.breaker_flags(text);
DROP TABLE econ.channel_spend_daily;
DROP TABLE econ.breaker_event;
DROP TABLE econ.breaker_state;
DROP TABLE econ.counselor_usage;
ALTER TABLE econ.ai_usage_ledger DROP CONSTRAINT ai_usage_ledger_outcome_check, DROP CONSTRAINT ai_usage_ledger_subsystem_check;
ALTER TABLE econ.ai_usage_ledger
  ADD CONSTRAINT ai_usage_ledger_outcome_check CHECK ((outcome = ANY (ARRAY['OK'::text, 'SCHEMA_INVALID'::text, 'ABSTAIN'::text,
    'BUDGET'::text, 'DEADLINE'::text, 'POLICY_DENIED'::text, 'ERROR'::text]))),
  ADD CONSTRAINT ai_usage_ledger_subsystem_check CHECK ((subsystem = ANY (ARRAY['WIKI_BASELINE'::text, 'WIKI_DEEP_VERIFY'::text,
    'MATCHING'::text, 'VOICE'::text, 'INTAKE_CHAT'::text, 'DOC_VLM'::text, 'ESSAY_REVIEW'::text, 'COUNSELOR'::text])));
REVOKE USAGE ON SCHEMA econ FROM ops_api;
-- E, D, C, B, A: every FK from a surviving schema into the four new ones must already be gone
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c
               JOIN pg_catalog.pg_class t ON t.oid = c.conrelid JOIN pg_catalog.pg_namespace tn ON tn.oid = t.relnamespace
               JOIN pg_catalog.pg_class r ON r.oid = c.confrelid JOIN pg_catalog.pg_namespace rn ON rn.oid = r.relnamespace
              WHERE c.contype = 'f' AND rn.nspname IN ('ops','msg','tel','fb') AND tn.nspname NOT IN ('ops','msg','tel','fb')) THEN
    RAISE EXCEPTION 'T6_DOWN_CROSS_SCHEMA_FK_REMAINS' USING ERRCODE = 'P0001'; END IF;
END $$;
DROP SCHEMA fb, tel, msg, ops CASCADE;
-- Roles are never dropped (cluster-wide). §1.K(i) proves 0 ACL entries remain for them.
RESET ROLE;
