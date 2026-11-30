-- migrate:up
-- ENG-T4 §2 (2026113000005): the migrate:up and migrate:down bodies below are VERBATIM from the vault spec
-- engineering/02-active-tranche.md §2. The only addition is the studio block (section 8) at the end of migrate:up.
CREATE SCHEMA IF NOT EXISTS commerce;
CREATE SCHEMA IF NOT EXISTS compliance;
CREATE SCHEMA IF NOT EXISTS apps;

GRANT USAGE ON SCHEMA commerce, compliance, apps TO app_core;

-- 0. Q3, Q4, 5(b) & Item 1 (180-Day Anti-Abuse Quota Tombstone) Upgrades on T2/T3 Schemas
ALTER TABLE econ.ai_usage_ledger DROP CONSTRAINT IF EXISTS ai_usage_ledger_family_check;
ALTER TABLE econ.ai_usage_ledger ADD CONSTRAINT ai_usage_ledger_family_check
  CHECK (family IN ('openai-gpt','google-gemini','elevenlabs','replay'));

ALTER TABLE econ.ai_usage_ledger DROP CONSTRAINT IF EXISTS ai_usage_ledger_subsystem_check;
ALTER TABLE econ.ai_usage_ledger ADD CONSTRAINT ai_usage_ledger_subsystem_check
  CHECK (subsystem IN ('WIKI_BASELINE','WIKI_DEEP_VERIFY','MATCHING','VOICE','INTAKE_CHAT','DOC_VLM','ESSAY_REVIEW','COUNSELOR'));

ALTER TABLE econ.ai_usage_ledger
  ADD COLUMN IF NOT EXISTS cost_basis text NOT NULL DEFAULT 'MEASURED'
  CHECK (cost_basis IN ('MEASURED','RESERVATION'));

ALTER TABLE intake.voice_quota
  ADD COLUMN IF NOT EXISTS paid_bonus_used boolean NOT NULL DEFAULT false;

-- Pseudonymous 180-day anti-abuse tombstone surviving U-2 account deletion (0 applicant_id, 0 raw PII)
CREATE TABLE intake.quota_tombstone (
  signal_kind           text NOT NULL CHECK (signal_kind IN ('ANCHOR','EMAIL')),
  signal_hmac           char(64) NOT NULL,
  calls_used            smallint NOT NULL DEFAULT 0 CHECK (calls_used >= 0),
  seconds_used          integer NOT NULL DEFAULT 0 CHECK (seconds_used >= 0),
  retry_used            boolean NOT NULL DEFAULT false,
  chat_sessions_today   smallint NOT NULL DEFAULT 0 CHECK (chat_sessions_today >= 0),
  chat_spend_usd_today  numeric(10,6) NOT NULL DEFAULT 0 CHECK (chat_spend_usd_today >= 0),
  chat_day_utc          date,
  abuse_banned_at       timestamptz,
  expires_at            timestamptz NOT NULL,
  updated_at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (signal_kind, signal_hmac)
);
CREATE INDEX idx_quota_tombstone_expires ON intake.quota_tombstone (expires_at);

-- Preserve 0004's identity.delete_account_cascade untouched! Use a BEFORE DELETE SECURITY DEFINER trigger (owned by migrator)
-- so intake.voice_quota is still intact before ON DELETE CASCADE runs, and app_core can NEVER tamper with tombstones.
CREATE OR REPLACE FUNCTION identity.snapshot_quota_tombstone_before_delete()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, identity, intake, pg_temp AS $$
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

CREATE TRIGGER trg_applicant_quota_tombstone
  BEFORE DELETE ON identity.applicant
  FOR EACH ROW EXECUTE FUNCTION identity.snapshot_quota_tombstone_before_delete();

CREATE OR REPLACE FUNCTION intake.record_chat_tombstone_spend(
  p_anchor_hmac char(64), p_email_hmac char(64), p_day_utc date, p_sessions smallint, p_spend_usd numeric(10,6)
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, intake, pg_temp AS $$
DECLARE
  v_exp timestamptz := now() + INTERVAL '180 days';
BEGIN
  INSERT INTO intake.quota_tombstone (signal_kind, signal_hmac, chat_day_utc, chat_sessions_today, chat_spend_usd_today, expires_at, updated_at)
  VALUES
    ('ANCHOR', p_anchor_hmac, p_day_utc, p_sessions, p_spend_usd, v_exp, now()),
    ('EMAIL',  p_email_hmac,  p_day_utc, p_sessions, p_spend_usd, v_exp, now())
  ON CONFLICT (signal_kind, signal_hmac) DO UPDATE SET
    chat_sessions_today  = CASE WHEN intake.quota_tombstone.chat_day_utc = EXCLUDED.chat_day_utc
                                THEN GREATEST(intake.quota_tombstone.chat_sessions_today, EXCLUDED.chat_sessions_today)
                                ELSE EXCLUDED.chat_sessions_today END,
    chat_spend_usd_today = CASE WHEN intake.quota_tombstone.chat_day_utc = EXCLUDED.chat_day_utc
                                THEN GREATEST(intake.quota_tombstone.chat_spend_usd_today, EXCLUDED.chat_spend_usd_today)
                                ELSE EXCLUDED.chat_spend_usd_today END,
    chat_day_utc         = EXCLUDED.chat_day_utc,
    expires_at           = GREATEST(intake.quota_tombstone.expires_at, EXCLUDED.expires_at),
    updated_at           = now();
END $$;

CREATE OR REPLACE FUNCTION intake.purge_expired_quota_tombstones()
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, intake, pg_temp AS $$
DECLARE
  v_count integer;
BEGIN
  DELETE FROM intake.quota_tombstone WHERE expires_at <= now();
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END $$;

-- 1. Commerce Pricing Catalog & Promo Codes
CREATE TABLE commerce.catalog_price (
  catalog           text NOT NULL CHECK (catalog IN ('BETA_PRE_VAT','OPTION_C_VAT_INCLUSIVE')),
  tier              text NOT NULL CHECK (tier IN ('T1','T2','T3')),
  price_eur_cents   bigint NOT NULL CHECK (price_eur_cents > 0),
  PRIMARY KEY (catalog, tier)
);

INSERT INTO commerce.catalog_price (catalog, tier, price_eur_cents) VALUES
  ('BETA_PRE_VAT',           'T1', 4500),
  ('BETA_PRE_VAT',           'T2', 6500),
  ('BETA_PRE_VAT',           'T3', 8500),
  ('OPTION_C_VAT_INCLUSIVE', 'T1', 4900),
  ('OPTION_C_VAT_INCLUSIVE', 'T2', 7200),
  ('OPTION_C_VAT_INCLUSIVE', 'T3', 9500)
ON CONFLICT (catalog, tier) DO UPDATE SET price_eur_cents = EXCLUDED.price_eur_cents;

CREATE TABLE commerce.promo_code (
  code                  varchar(64) PRIMARY KEY,
  kind                  text NOT NULL CHECK (kind IN ('PEER_REFERRAL','IELTS_PARTNER','AMBASSADOR')),
  owner_applicant_id    uuid REFERENCES identity.applicant(id) ON DELETE SET NULL,
  beneficiary_ref       text,           -- Partner VOEN/ID or Path-A Ambassador ID
  partner_bounty_cents  bigint CHECK (partner_bounty_cents IS NULL OR (partner_bounty_cents > 0 AND partner_bounty_cents <= 3500)),
  discount_eur_cents    bigint NOT NULL DEFAULT 2000 CHECK (discount_eur_cents = 2000),
  active                boolean NOT NULL DEFAULT true,
  created_at            timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'PEER_REFERRAL') = (owner_applicant_id IS NOT NULL))
);

-- 2. Quotes, Orders, Order Items & Parent Pay Links
CREATE TABLE commerce.quote (
  id                    uuid PRIMARY KEY,
  applicant_id          uuid NOT NULL REFERENCES identity.applicant(id) ON DELETE CASCADE,
  inputs_json           jsonb NOT NULL,
  result_json           jsonb NOT NULL,
  priced_sha256         char(64) NOT NULL,
  expires_at            timestamptz NOT NULL, -- created_at + 15 min
  created_at            timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE commerce."order" (
  id                          uuid PRIMARY KEY,
  order_ref                   varchar(32) NOT NULL UNIQUE, -- human-readable e.g. 'PRM-2027-XXXX'
  applicant_id                uuid REFERENCES identity.applicant(id) ON DELETE SET NULL, -- NULLed only on U-2 delete of a PAID account to preserve Estonian OÜ accounting
  quote_id                    uuid REFERENCES commerce.quote(id) ON DELETE SET NULL,
  season_code                 varchar(32) NOT NULL,
  catalog_used                text NOT NULL CHECK (catalog_used IN ('BETA_PRE_VAT','OPTION_C_VAT_INCLUSIVE')),
  founding_beta_applied       boolean NOT NULL DEFAULT false,
  promo_code                  varchar(64) REFERENCES commerce.promo_code(code),
  priced_inputs_json          jsonb NOT NULL,
  priced_sha256               char(64) NOT NULL,
  status                      text NOT NULL CHECK (status IN (
                                'PENDING_PAYMENT','PENDING_PARENT','PAID','FAILED','CANCELLED','PARTIALLY_REFUNDED','REFUNDED','DISPUTED')),
  paid_by_role                text CHECK (paid_by_role IN ('STUDENT','PARENT')),
  currency                    char(3) NOT NULL DEFAULT 'EUR' CHECK (currency = 'EUR'),
  tax_jurisdiction            char(2) NOT NULL,
  az_vat_regime               text NOT NULL CHECK (az_vat_regime IN ('PRE_STS_BETA','POST_STS_INCLUSIVE')),
  list_subtotal_eur_cents     bigint NOT NULL CHECK (list_subtotal_eur_cents >= 0),
  tier1_discount_eur_cents    bigint NOT NULL DEFAULT 0 CHECK (tier1_discount_eur_cents >= 0),
  promo_discount_eur_cents    bigint NOT NULL DEFAULT 0 CHECK (promo_discount_eur_cents IN (0, 2000)),
  swap_credit_used_eur_cents  bigint NOT NULL DEFAULT 0 CHECK (swap_credit_used_eur_cents >= 0),
  promo_credit_used_eur_cents bigint NOT NULL DEFAULT 0 CHECK (promo_credit_used_eur_cents >= 0),
  gross_eur_cents             bigint NOT NULL CHECK (gross_eur_cents >= 0),
  vat_eur_cents               bigint NOT NULL DEFAULT 0 CHECK (vat_eur_cents >= 0),
  net_eur_cents               bigint NOT NULL CHECK (net_eur_cents >= 0),
  provider_payment_intent_id  text UNIQUE,
  requires_guardian           boolean NOT NULL DEFAULT false,
  guardian_name               text,
  guardian_email              text,
  payment_window_expires_at   timestamptz NOT NULL,
  close_reason                text CHECK (close_reason IN ('WINDOW_EXPIRED','LINK_EXPIRED','CART_EDIT','PI_CANCELED','OPS')),
  processing_rearm_count      smallint NOT NULL DEFAULT 0 CHECK (processing_rearm_count >= 0),
  paid_at                     timestamptz,
  vos_55_email_delivered_at   timestamptz,
  created_at                  timestamptz NOT NULL DEFAULT now(),
  CHECK (gross_eur_cents = vat_eur_cents + net_eur_cents),
  CHECK (NOT founding_beta_applied OR promo_discount_eur_cents = 0),
  CHECK (status <> 'PAID' OR NOT requires_guardian OR (guardian_name IS NOT NULL AND guardian_email IS NOT NULL))
);
CREATE INDEX idx_order_applicant ON commerce."order" (applicant_id);

CREATE TABLE commerce.order_item (
  id                          uuid PRIMARY KEY,
  order_id                    uuid NOT NULL REFERENCES commerce."order"(id) ON DELETE CASCADE,
  program_id                  text NOT NULL REFERENCES wiki.program(id),
  program_season_spec_id      uuid NOT NULL REFERENCES wiki.program_season_spec(id),
  admission_season            varchar(32) NOT NULL,
  pricing_tier_code           text NOT NULL CHECK (pricing_tier_code IN ('T1','T2','T3')),
  unit_price_eur_cents        bigint NOT NULL CHECK (unit_price_eur_cents > 0),
  discount_eur_cents          bigint NOT NULL DEFAULT 0 CHECK (discount_eur_cents >= 0 AND discount_eur_cents <= unit_price_eur_cents),
  effective_cash_eur_cents    bigint NOT NULL CHECK (effective_cash_eur_cents >= 0),
  refunded_eur_cents          bigint NOT NULL DEFAULT 0 CHECK (refunded_eur_cents >= 0 AND refunded_eur_cents <= effective_cash_eur_cents),
  item_status                 text NOT NULL DEFAULT 'ACTIVE' CHECK (item_status IN (
                                'ACTIVE','SWAPPED_PRE_PREFILL','CREDITED_INELIGIBLE','REFUNDED')),
  scenario_a_choice_pending   boolean NOT NULL DEFAULT false,
  created_at                  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE commerce.parent_pay_link (
  id                  uuid PRIMARY KEY,
  order_id            uuid NOT NULL REFERENCES commerce."order"(id) ON DELETE CASCADE,
  token_sha256        char(64) NOT NULL UNIQUE,
  status              text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','CONSUMED','REVOKED','EXPIRED')),
  expires_at          timestamptz NOT NULL, -- created_at + 24 h
  consumed_at         timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX idx_parent_link_one_active ON commerce.parent_pay_link (order_id) WHERE status = 'ACTIVE';

-- 3. Append-Only Credit Ledger (Written ONLY via SECURITY DEFINER Functions + Deferred Leaf Conservation)
CREATE TABLE commerce.credit_ledger (
  id                  uuid PRIMARY KEY,
  applicant_id        uuid NOT NULL, -- No FK to identity.applicant because ledger is strictly append-only (42501 on UPDATE/DELETE)
  credit_type         text NOT NULL CHECK (credit_type IN ('SWAP_CREDIT','PROMO_CREDIT')),
  status              text NOT NULL CHECK (status IN (
                        'PENDING_VEST','PENDING_PASSPORT_MRZ','HELD_SIBLING_REVIEW',
                        'AVAILABLE','RESERVED','CONSUMED','CLAWED_BACK','EXPIRED')),
  amount_eur_cents    bigint NOT NULL CHECK (amount_eur_cents > 0),
  root_id             uuid NOT NULL REFERENCES commerce.credit_ledger(id),
  supersedes_id       uuid UNIQUE REFERENCES commerce.credit_ledger(id),
  split_from_id       uuid UNIQUE REFERENCES commerce.credit_ledger(id),
  season_code         varchar(32) NOT NULL,
  reason_code         text NOT NULL CHECK (reason_code IN (
                        'PRE_PREFILL_SWAP_CREDIT','INELIGIBLE_POST_PAYMENT','REFERRAL_EARNED',
                        'SCENARIO_A','SCENARIO_D','OPS_CORRECTION','RESERVED_FOR_ORDER',
                        'APPLIED_TO_ORDER','RESERVATION_RELEASED','PARTIAL_REMAINDER','EXPIRY','VEST_RESULT')),
  justification       text CHECK (reason_code <> 'OPS_CORRECTION' OR length(justification) >= 20),
  order_id            uuid REFERENCES commerce."order"(id) ON DELETE SET NULL,
  order_item_id       uuid REFERENCES commerce.order_item(id) ON DELETE SET NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  expires_at          timestamptz NOT NULL,
  CHECK ((root_id = id) = (supersedes_id IS NULL AND split_from_id IS NULL)),
  CHECK (supersedes_id IS NULL OR split_from_id IS NULL),
  CHECK (status <> 'RESERVED' OR order_id IS NOT NULL)
);
CREATE INDEX idx_credit_ledger_applicant ON commerce.credit_ledger (applicant_id, credit_type, status);
CREATE INDEX idx_credit_ledger_root      ON commerce.credit_ledger (root_id);

CREATE OR REPLACE VIEW commerce.credit_head AS
SELECT r.*
  FROM commerce.credit_ledger r
 WHERE NOT EXISTS (
   SELECT 1 FROM commerce.credit_ledger c
    WHERE c.supersedes_id = r.id OR c.split_from_id = r.id
 );

CREATE OR REPLACE FUNCTION commerce.forbid_ledger_mutation()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, commerce, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'CREDIT_LEDGER_APPEND_ONLY' USING ERRCODE = '42501';
END $$;
CREATE TRIGGER trg_credit_ledger_no_mut   BEFORE UPDATE OR DELETE ON commerce.credit_ledger FOR EACH ROW EXECUTE FUNCTION commerce.forbid_ledger_mutation();
CREATE TRIGGER trg_credit_ledger_no_trunc BEFORE TRUNCATE ON commerce.credit_ledger FOR EACH STATEMENT EXECUTE FUNCTION commerce.forbid_ledger_mutation();

CREATE OR REPLACE FUNCTION commerce.credit_before_insert_guard()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, commerce, pg_temp AS $$
DECLARE
  v_parent commerce.credit_ledger%ROWTYPE;
  v_season_sum bigint;
BEGIN
  IF NEW.root_id = NEW.id THEN
    NEW.expires_at := NEW.created_at + INTERVAL '12 months';
    -- GR-TAX-008: €150/season cap over originating PROMO_CREDIT roots only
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
    -- Terminal states can never produce children
    IF v_parent.status IN ('CONSUMED','EXPIRED','CLAWED_BACK') THEN
      RAISE EXCEPTION 'CREDIT_TERMINAL_STATE' USING ERRCODE = '23514';
    END IF;
    -- Inherit immutable root invariants
    IF NEW.root_id <> v_parent.root_id
       OR NEW.applicant_id <> v_parent.applicant_id
       OR NEW.credit_type <> v_parent.credit_type
       OR NEW.season_code <> v_parent.season_code THEN
      RAISE EXCEPTION 'CREDIT_LINEAGE_MISMATCH' USING ERRCODE = '23514';
    END IF;
    NEW.expires_at := v_parent.expires_at;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_credit_before_insert BEFORE INSERT ON commerce.credit_ledger FOR EACH ROW EXECUTE FUNCTION commerce.credit_before_insert_guard();

CREATE OR REPLACE FUNCTION commerce.assert_credit_conservation()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, commerce, pg_temp AS $$
DECLARE
  v_root_amt bigint;
  v_leaf_sum bigint;
BEGIN
  SELECT amount_eur_cents INTO v_root_amt FROM commerce.credit_ledger WHERE id = NEW.root_id;
  SELECT coalesce(sum(r.amount_eur_cents), 0) INTO v_leaf_sum
    FROM commerce.credit_ledger r
   WHERE r.root_id = NEW.root_id
     AND NOT EXISTS (
       SELECT 1 FROM commerce.credit_ledger c
        WHERE c.supersedes_id = r.id OR c.split_from_id = r.id
     );
  IF v_leaf_sum <> v_root_amt THEN
    RAISE EXCEPTION 'CREDIT_CONSERVATION_VIOLATION: root=% expected=% got=%', NEW.root_id, v_root_amt, v_leaf_sum
      USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER trg_credit_conservation
  AFTER INSERT ON commerce.credit_ledger
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION commerce.assert_credit_conservation();

-- SECURITY DEFINER Credit Ledger Operations (sole write interface for app_core)
CREATE OR REPLACE FUNCTION commerce.credit_earn(
  p_id uuid, p_applicant_id uuid, p_credit_type text, p_initial_status text,
  p_amount_eur_cents bigint, p_season_code varchar(32), p_reason_code text,
  p_order_id uuid DEFAULT NULL, p_order_item_id uuid DEFAULT NULL, p_justification text DEFAULT NULL
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, commerce, pg_temp AS $$
BEGIN
  INSERT INTO commerce.credit_ledger (
    id, applicant_id, credit_type, status, amount_eur_cents, root_id,
    season_code, reason_code, order_id, order_item_id, justification
  ) VALUES (
    p_id, p_applicant_id, p_credit_type, p_initial_status, p_amount_eur_cents, p_id,
    p_season_code, p_reason_code, p_order_id, p_order_item_id, p_justification
  );
  RETURN p_id;
END $$;

CREATE OR REPLACE FUNCTION commerce.credit_reserve(
  p_head_id uuid, p_reserve_id uuid, p_remainder_id uuid,
  p_amount_eur_cents bigint, p_order_id uuid
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, commerce, pg_temp AS $$
DECLARE
  v_head commerce.credit_ledger%ROWTYPE;
BEGIN
  SELECT * INTO v_head FROM commerce.credit_ledger WHERE id = p_head_id FOR UPDATE;
  IF NOT FOUND OR v_head.status <> 'AVAILABLE' OR v_head.expires_at <= now() THEN
    RAISE EXCEPTION 'CREDIT_HEAD_NOT_AVAILABLE' USING ERRCODE = '23514';
  END IF;
  IF p_amount_eur_cents <= 0 OR p_amount_eur_cents > v_head.amount_eur_cents THEN
    RAISE EXCEPTION 'INVALID_RESERVE_AMOUNT' USING ERRCODE = '23514';
  END IF;

  INSERT INTO commerce.credit_ledger (
    id, applicant_id, credit_type, status, amount_eur_cents, root_id, supersedes_id,
    season_code, reason_code, order_id, expires_at
  ) VALUES (
    p_reserve_id, v_head.applicant_id, v_head.credit_type, 'RESERVED', p_amount_eur_cents,
    v_head.root_id, v_head.id, v_head.season_code, 'RESERVED_FOR_ORDER', p_order_id, v_head.expires_at
  );

  IF p_amount_eur_cents < v_head.amount_eur_cents THEN
    IF p_remainder_id IS NULL THEN
      RAISE EXCEPTION 'REMAINDER_ID_REQUIRED_ON_SPLIT' USING ERRCODE = '23514';
    END IF;
    INSERT INTO commerce.credit_ledger (
      id, applicant_id, credit_type, status, amount_eur_cents, root_id, split_from_id,
      season_code, reason_code, expires_at
    ) VALUES (
      p_remainder_id, v_head.applicant_id, v_head.credit_type, 'AVAILABLE',
      v_head.amount_eur_cents - p_amount_eur_cents, v_head.root_id, v_head.id,
      v_head.season_code, 'PARTIAL_REMAINDER', v_head.expires_at
    );
  END IF;
END $$;

CREATE OR REPLACE FUNCTION commerce.credit_release_for_order(p_order_id uuid)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, commerce, pg_temp AS $$
DECLARE
  r commerce.credit_ledger%ROWTYPE;
  v_count integer := 0;
  v_next_status text;
  v_reason text;
BEGIN
  FOR r IN
    SELECT h.* FROM commerce.credit_head h
     WHERE h.order_id = p_order_id AND h.status = 'RESERVED'
     ORDER BY h.id
  LOOP
    IF now() >= r.expires_at THEN
      v_next_status := 'EXPIRED';
      v_reason := 'EXPIRY';
    ELSE
      v_next_status := 'AVAILABLE';
      v_reason := 'RESERVATION_RELEASED';
    END IF;
    INSERT INTO commerce.credit_ledger (
      id, applicant_id, credit_type, status, amount_eur_cents, root_id, supersedes_id,
      season_code, reason_code, order_id, expires_at
    ) VALUES (
      pg_catalog.gen_random_uuid(), r.applicant_id, r.credit_type, v_next_status, r.amount_eur_cents,
      r.root_id, r.id, r.season_code, v_reason, p_order_id, r.expires_at
    );
    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END $$;

CREATE OR REPLACE FUNCTION commerce.credit_consume_for_order(p_order_id uuid)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, commerce, pg_temp AS $$
DECLARE
  r commerce.credit_ledger%ROWTYPE;
  v_count integer := 0;
BEGIN
  FOR r IN
    SELECT h.* FROM commerce.credit_head h
     WHERE h.order_id = p_order_id AND h.status = 'RESERVED'
     ORDER BY h.id
  LOOP
    INSERT INTO commerce.credit_ledger (
      id, applicant_id, credit_type, status, amount_eur_cents, root_id, supersedes_id,
      season_code, reason_code, order_id, expires_at
    ) VALUES (
      pg_catalog.gen_random_uuid(), r.applicant_id, r.credit_type, 'CONSUMED', r.amount_eur_cents,
      r.root_id, r.id, r.season_code, 'APPLIED_TO_ORDER', p_order_id, r.expires_at
    );
    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END $$;

CREATE OR REPLACE FUNCTION commerce.credit_transition(
  p_head_id uuid, p_new_id uuid, p_to_status text, p_reason_code text, p_justification text DEFAULT NULL
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, commerce, pg_temp AS $$
DECLARE
  v_head commerce.credit_ledger%ROWTYPE;
  v_allowed boolean := false;
BEGIN
  SELECT * INTO v_head FROM commerce.credit_ledger WHERE id = p_head_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'CREDIT_HEAD_NOT_FOUND' USING ERRCODE = '23503';
  END IF;
  v_allowed := (v_head.status = 'PENDING_VEST'         AND p_to_status IN ('AVAILABLE','CLAWED_BACK','PENDING_PASSPORT_MRZ'))
            OR (v_head.status = 'PENDING_PASSPORT_MRZ' AND p_to_status IN ('HELD_SIBLING_REVIEW','AVAILABLE','CLAWED_BACK'))
            OR (v_head.status = 'HELD_SIBLING_REVIEW'  AND p_to_status IN ('AVAILABLE','CLAWED_BACK'))
            OR (v_head.status = 'AVAILABLE'            AND p_to_status IN ('EXPIRED','CLAWED_BACK'));
  IF NOT v_allowed THEN
    RAISE EXCEPTION 'INVALID_CREDIT_TRANSITION: % -> %', v_head.status, p_to_status USING ERRCODE = '23514';
  END IF;

  INSERT INTO commerce.credit_ledger (
    id, applicant_id, credit_type, status, amount_eur_cents, root_id, supersedes_id,
    season_code, reason_code, order_id, order_item_id, justification, expires_at
  ) VALUES (
    p_new_id, v_head.applicant_id, v_head.credit_type, p_to_status, v_head.amount_eur_cents,
    v_head.root_id, v_head.id, v_head.season_code, p_reason_code, v_head.order_id,
    v_head.order_item_id, p_justification, v_head.expires_at
  );
  RETURN p_new_id;
END $$;

-- 4. Anti-Fraud Dedupe Signals, CAC Payouts & Permanent Stripe Webhook Dedupe
CREATE TABLE commerce.fraud_identity_signal (
  applicant_id          uuid PRIMARY KEY REFERENCES identity.applicant(id) ON DELETE CASCADE,
  email_canonical_hmac  char(64) NOT NULL,
  phone_hmac            char(64),
  card_fingerprint_hmac char(64),
  icao_mrz_hmac         char(64), -- Populated in T5 Stage 5 Vault
  pepper_version        smallint NOT NULL DEFAULT 1,
  updated_at            timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE commerce.cac_payout (
  id                    uuid PRIMARY KEY,
  referee_order_id      uuid NOT NULL UNIQUE REFERENCES commerce."order"(id),
  beneficiary_kind      text NOT NULL CHECK (beneficiary_kind IN ('IELTS_PARTNER','AMBASSADOR')),
  beneficiary_ref       text NOT NULL,
  amount_eur_cents      bigint NOT NULL CHECK (amount_eur_cents > 0 AND amount_eur_cents <= 3500),
  status                text NOT NULL DEFAULT 'PENDING_VEST' CHECK (status IN ('PENDING_VEST','APPROVED','CLAWED_BACK','PAID')),
  created_at            timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE commerce.stripe_event (
  id                    text PRIMARY KEY, -- Stripe evt_... (permanent dedupe, never TTL-purged)
  event_type            text NOT NULL,
  payload_allowlisted   jsonb NOT NULL,
  received_at           timestamptz NOT NULL DEFAULT now()
);

-- 5. Redaction-Safe Hash-Chained Compliance Logs (Zero Session GUCs — Uses privileged_redaction_guard)
CREATE TABLE compliance.chain_head (
  table_name            text PRIMARY KEY,
  record_sha256         char(64) NOT NULL
);
INSERT INTO compliance.chain_head (table_name, record_sha256) VALUES
  ('checkout_attestation_log', repeat('0', 64)),
  ('non_eu_vat_evidence',      repeat('0', 64))
ON CONFLICT (table_name) DO NOTHING;

CREATE TABLE compliance.privileged_redaction_guard (
  table_name            text NOT NULL,
  row_id                uuid NOT NULL,
  PRIMARY KEY (table_name, row_id)
);

CREATE TABLE compliance.checkout_attestation_log (
  id                        uuid PRIMARY KEY,
  order_id                  uuid NOT NULL REFERENCES commerce."order"(id),
  kind                      text NOT NULL CHECK (kind IN ('ATTESTATION','DELIVERY_PROOF')),
  items_json                jsonb NOT NULL DEFAULT '[]'::jsonb,
  locale                    char(2) NOT NULL CHECK (locale IN ('az','ru','en')),
  signed_at_utc             timestamptz NOT NULL DEFAULT now(),
  client_ip                 text,
  user_agent                text,
  cardholder_email          text,
  guardian_name             text,
  guardian_email            text,
  vos_55_email_delivered_at timestamptz,
  field_digests_json        jsonb NOT NULL, -- Keyed HMAC-SHA256 digests per column; survives PII NULLing!
  redacted_at               timestamptz,
  redaction_reason          text,
  prev_record_sha256        char(64) NOT NULL,
  record_sha256             char(64) NOT NULL
);

CREATE TABLE compliance.non_eu_vat_evidence (
  id                        uuid PRIMARY KEY,
  order_id                  uuid REFERENCES commerce."order"(id),
  attempt_id                uuid NOT NULL,
  ip_country                char(2),
  card_bin_country          char(2),
  declared_residency        char(2) NOT NULL,
  vpn_detected              boolean NOT NULL DEFAULT false,
  asn                       integer,
  fx_rate_source            text NOT NULL DEFAULT 'ECB' CHECK (fx_rate_source IN ('CBAR','ECB')),
  fx_rate                   numeric(10,4) NOT NULL DEFAULT 1.8800,
  outcome                   text NOT NULL CHECK (outcome IN ('ACCEPTED','REJECTED')),
  client_ip                 text,
  field_digests_json        jsonb NOT NULL,
  redacted_at               timestamptz,
  redaction_reason          text,
  prev_record_sha256        char(64) NOT NULL,
  record_sha256             char(64) NOT NULL,
  created_at                timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION compliance.chain_before_insert()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, compliance, pg_temp AS $$
DECLARE
  v_prev char(64);
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('compliance:' || TG_TABLE_NAME));
  SELECT record_sha256 INTO v_prev FROM compliance.chain_head WHERE table_name = TG_TABLE_NAME FOR UPDATE;
  NEW.prev_record_sha256 := coalesce(v_prev, repeat('0', 64));
  NEW.record_sha256 := pg_catalog.encode(
    pg_catalog.sha256(pg_catalog.convert_to(NEW.prev_record_sha256 || NEW.field_digests_json::text, 'UTF8')),
    'hex'
  );
  UPDATE compliance.chain_head SET record_sha256 = NEW.record_sha256 WHERE table_name = TG_TABLE_NAME;
  RETURN NEW;
END $$;

CREATE TRIGGER trg_chain_attestation BEFORE INSERT ON compliance.checkout_attestation_log
  FOR EACH ROW EXECUTE FUNCTION compliance.chain_before_insert();
CREATE TRIGGER trg_chain_vat_evidence BEFORE INSERT ON compliance.non_eu_vat_evidence
  FOR EACH ROW EXECUTE FUNCTION compliance.chain_before_insert();

CREATE OR REPLACE FUNCTION compliance.forbid_mutation()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, compliance, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     AND OLD.redacted_at IS NULL
     AND NEW.redacted_at IS NOT NULL
     AND NEW.record_sha256 = OLD.record_sha256
     AND NEW.prev_record_sha256 = OLD.prev_record_sha256
     AND NEW.field_digests_json = OLD.field_digests_json
     AND EXISTS (SELECT 1 FROM compliance.privileged_redaction_guard WHERE table_name = TG_TABLE_NAME AND row_id = OLD.id) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'WORM_VIOLATION' USING ERRCODE = '42501';
END $$;

CREATE TRIGGER trg_worm_attestation       BEFORE UPDATE OR DELETE ON compliance.checkout_attestation_log FOR EACH ROW EXECUTE FUNCTION compliance.forbid_mutation();
CREATE TRIGGER trg_worm_attestation_trunc BEFORE TRUNCATE ON compliance.checkout_attestation_log FOR EACH STATEMENT EXECUTE FUNCTION compliance.forbid_mutation();
CREATE TRIGGER trg_worm_vat               BEFORE UPDATE OR DELETE ON compliance.non_eu_vat_evidence FOR EACH ROW EXECUTE FUNCTION compliance.forbid_mutation();
CREATE TRIGGER trg_worm_vat_trunc         BEFORE TRUNCATE ON compliance.non_eu_vat_evidence FOR EACH STATEMENT EXECUTE FUNCTION compliance.forbid_mutation();

CREATE OR REPLACE FUNCTION compliance.redact_order_pii(p_order_id uuid, p_reason text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, compliance, pg_temp AS $$
DECLARE
  r record;
  v_count integer := 0;
BEGIN
  IF length(coalesce(trim(p_reason), '')) < 10 THEN
    RAISE EXCEPTION 'REDACTION_REASON_TOO_SHORT' USING ERRCODE = '23514';
  END IF;
  FOR r IN SELECT id FROM compliance.checkout_attestation_log WHERE order_id = p_order_id AND redacted_at IS NULL LOOP
    INSERT INTO compliance.privileged_redaction_guard (table_name, row_id) VALUES ('checkout_attestation_log', r.id);
    UPDATE compliance.checkout_attestation_log
       SET client_ip = NULL, user_agent = NULL, cardholder_email = NULL,
           guardian_name = NULL, guardian_email = NULL,
           redacted_at = now(), redaction_reason = p_reason
     WHERE id = r.id;
    DELETE FROM compliance.privileged_redaction_guard WHERE table_name = 'checkout_attestation_log' AND row_id = r.id;
    v_count := v_count + 1;
  END LOOP;
  FOR r IN SELECT id FROM compliance.non_eu_vat_evidence WHERE order_id = p_order_id AND redacted_at IS NULL LOOP
    INSERT INTO compliance.privileged_redaction_guard (table_name, row_id) VALUES ('non_eu_vat_evidence', r.id);
    UPDATE compliance.non_eu_vat_evidence
       SET client_ip = NULL, redacted_at = now(), redaction_reason = p_reason
     WHERE id = r.id;
    DELETE FROM compliance.privileged_redaction_guard WHERE table_name = 'non_eu_vat_evidence' AND row_id = r.id;
    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END $$;

-- 6. Stage 3->4 Application Stub & Data-Driven Timers (`WF-21`)
CREATE TABLE apps.application (
  id                        uuid PRIMARY KEY,
  applicant_id              uuid NOT NULL REFERENCES identity.applicant(id) ON DELETE CASCADE,
  order_id                  uuid NOT NULL REFERENCES commerce."order"(id) ON DELETE CASCADE,
  order_item_id             uuid NOT NULL UNIQUE REFERENCES commerce.order_item(id) ON DELETE CASCADE,
  program_id                text NOT NULL REFERENCES wiki.program(id),
  program_season_spec_id    uuid NOT NULL REFERENCES wiki.program_season_spec(id),
  admission_season          varchar(32) NOT NULL,
  status                    text NOT NULL DEFAULT 'PAID_RESOLVING_REQ' CHECK (status IN (
                              'PAID_RESOLVING_REQ','OPS_REVIEW_REQ','COLLECTING_DOCS','READY_TO_SUBMIT',
                              'SUBMITTED','DECISION_RECEIVED','HANDED_OVER','SWAPPED_CLOSED',
                              'CANCELLED_INELIGIBLE','EXPIRED_MISSED_DEADLINE')),
  swap_locked_at            timestamptz,
  external_application_ref  text,
  submitted_at              timestamptz,
  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_application_applicant ON apps.application (applicant_id, status);

CREATE TABLE apps.due_timer (
  id                  uuid PRIMARY KEY,
  kind                text NOT NULL CHECK (kind IN (
                        'ORDER_PAYMENT_WINDOW','PARENT_LINK_EXPIRY','REWARD_VEST_72H',
                        'SCENARIO_A_REMINDER_48H','CREDIT_EXPIRY','DISPUTE_REVIEW_20H',
                        'PORTAL_CHECK_7D','DEADLINE_14D','DEADLINE_72H','APP_DEADLINE')),
  dedupe_key          text NOT NULL UNIQUE,
  target_id           uuid NOT NULL,
  payload_json        jsonb NOT NULL DEFAULT '{}'::jsonb,
  run_at              timestamptz NOT NULL,
  claimed_at          timestamptz,
  fired_at            timestamptz,
  cancelled_at        timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_due_timer_pending ON apps.due_timer (run_at) WHERE fired_at IS NULL AND cancelled_at IS NULL;

-- 7. Role Grants & Privilege Walls
GRANT SELECT ON intake.quota_tombstone TO app_core;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON intake.quota_tombstone FROM app_core, PUBLIC;
REVOKE ALL ON FUNCTION intake.record_chat_tombstone_spend(char(64),char(64),date,smallint,numeric), intake.purge_expired_quota_tombstones() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION intake.record_chat_tombstone_spend(char(64),char(64),date,smallint,numeric), intake.purge_expired_quota_tombstones() TO app_core;
GRANT SELECT, INSERT, UPDATE, DELETE ON commerce.catalog_price, commerce.promo_code, commerce.quote,
  commerce."order", commerce.order_item, commerce.parent_pay_link, commerce.fraud_identity_signal,
  commerce.cac_payout, apps.application, apps.due_timer TO app_core;

GRANT SELECT, INSERT ON commerce.stripe_event TO app_core;
REVOKE UPDATE, DELETE, TRUNCATE ON commerce.stripe_event FROM app_core, PUBLIC;

GRANT SELECT ON commerce.credit_ledger, commerce.credit_head TO app_core;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON commerce.credit_ledger FROM app_core, PUBLIC;
REVOKE ALL ON FUNCTION
  commerce.credit_earn(uuid,uuid,text,text,bigint,varchar,text,uuid,uuid,text),
  commerce.credit_reserve(uuid,uuid,uuid,bigint,uuid),
  commerce.credit_release_for_order(uuid),
  commerce.credit_consume_for_order(uuid),
  commerce.credit_transition(uuid,uuid,text,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  commerce.credit_earn(uuid,uuid,text,text,bigint,varchar,text,uuid,uuid,text),
  commerce.credit_reserve(uuid,uuid,uuid,bigint,uuid),
  commerce.credit_release_for_order(uuid),
  commerce.credit_consume_for_order(uuid),
  commerce.credit_transition(uuid,uuid,text,text,text) TO app_core;

GRANT SELECT, INSERT ON compliance.checkout_attestation_log, compliance.non_eu_vat_evidence TO app_core;
GRANT SELECT ON compliance.chain_head TO app_core;
REVOKE ALL ON compliance.privileged_redaction_guard FROM app_core, PUBLIC;
REVOKE UPDATE, DELETE, TRUNCATE ON compliance.checkout_attestation_log, compliance.non_eu_vat_evidence, compliance.chain_head FROM app_core, PUBLIC;
REVOKE ALL ON FUNCTION compliance.redact_order_pii(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION compliance.redact_order_pii(uuid, text) TO app_core, ops_admin;

-- 8. Studio additive block (nothing above is changed). `ops_admin` holds EXECUTE on compliance.redact_order_pii;
-- executing a function also requires USAGE on its schema, so the ops redaction path needs it.
GRANT USAGE ON SCHEMA compliance TO ops_admin;

-- migrate:down
DROP TRIGGER IF EXISTS trg_applicant_quota_tombstone ON identity.applicant;
DROP FUNCTION IF EXISTS identity.snapshot_quota_tombstone_before_delete();
DROP FUNCTION IF EXISTS intake.record_chat_tombstone_spend(char(64),char(64),date,smallint,numeric);
DROP FUNCTION IF EXISTS intake.purge_expired_quota_tombstones();
DROP TABLE IF EXISTS intake.quota_tombstone;
DROP SCHEMA IF EXISTS apps CASCADE;
DROP SCHEMA IF EXISTS compliance CASCADE;
DROP SCHEMA IF EXISTS commerce CASCADE;
ALTER TABLE intake.voice_quota DROP COLUMN IF EXISTS paid_bonus_used;
ALTER TABLE econ.ai_usage_ledger DROP COLUMN IF EXISTS cost_basis;
