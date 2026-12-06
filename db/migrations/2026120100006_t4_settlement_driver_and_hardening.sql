-- migrate:up
-- 1. A1/A2/A3/A4/F-3/F-4/NEW-8/M-j/R-6/R-13/R-14/R-15: Timeout backstop, mutex table, 8-kind obligation & 8 non-partial indexes
ALTER ROLE app_core SET idle_in_transaction_session_timeout = '15s';

CREATE TABLE commerce.settlement_mutex (
  id boolean PRIMARY KEY DEFAULT true CHECK (id)
);
REVOKE ALL ON commerce.settlement_mutex FROM PUBLIC;
GRANT SELECT, UPDATE ON commerce.settlement_mutex TO app_core, ops_admin;

ALTER TABLE apps.due_timer DROP CONSTRAINT IF EXISTS due_timer_kind_check;
ALTER TABLE apps.due_timer ADD CONSTRAINT due_timer_kind_check CHECK (kind IN (
  'COMMERCE_DRIVE','ORDER_PAYMENT_WINDOW','PARENT_LINK_EXPIRY','REWARD_VEST_72H',
  'SCENARIO_A_REMINDER_48H','CREDIT_EXPIRY','DISPUTE_REVIEW_20H',
  'PORTAL_CHECK_7D','DEADLINE_14D','DEADLINE_72H','APP_DEADLINE'
));

CREATE TABLE commerce.settlement_obligation (
  id                   uuid PRIMARY KEY,
  dedupe_key           text NOT NULL UNIQUE,
  kind                 text NOT NULL CHECK (kind IN (
                         'ORDER_PAID','CLOSE_ORDER','CANCEL_INTENT','FULL_REFUND','PARTIAL_REFUND','DISPUTE','SEND_RECEIPT','RECORD_VAT_EVIDENCE')),
  order_id             uuid REFERENCES commerce."order"(id) ON DELETE RESTRICT,
  order_item_id        uuid REFERENCES commerce.order_item(id) ON DELETE RESTRICT,
  payment_intent_id    text,
  amount_eur_cents     bigint CHECK (amount_eur_cents IS NULL OR amount_eur_cents > 0),
  reason_code          text NOT NULL,
  status               text NOT NULL DEFAULT 'PENDING' CHECK (status IN (
                         'PENDING','VENDOR_PENDING','SUCCEEDED','MANUAL_PAYOUT_REQUIRED')),
  failure_epoch        smallint NOT NULL DEFAULT 0 CHECK (failure_epoch >= 0),
  vendor_refund_id     text,
  attempts             integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  consecutive_failures smallint NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  first_create_sent_at timestamptz,
  first_succeeded_at   timestamptz,
  dispute_status       text CHECK (dispute_status IN (
                         'warning_needs_response','warning_under_review','warning_closed',
                         'needs_response','under_review','won','lost')),
  ops_resolution       text CHECK (ops_resolution IN (
                         'CLAIM_IN_PROGRESS','PAID_MANUALLY','SETTLED_VIA_CHARGEBACK',
                         'DISPUTE_WON_REFUND_ISSUED','UNKNOWN_ORDER_REFUNDED','UNKNOWN_ORDER_RETAINED')),
  last_error           text CHECK (last_error IS NULL OR (length(last_error) <= 160 AND position('@' in last_error) = 0)),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_settlement_obligation_open   ON commerce.settlement_obligation (status, updated_at) WHERE status IN ('PENDING','VENDOR_PENDING');
CREATE INDEX idx_settlement_obligation_manual ON commerce.settlement_obligation (updated_at) WHERE status = 'MANUAL_PAYOUT_REQUIRED';
CREATE INDEX idx_settlement_obligation_pi     ON commerce.settlement_obligation (payment_intent_id) WHERE payment_intent_id IS NOT NULL;
CREATE INDEX idx_settlement_obligation_order  ON commerce.settlement_obligation (order_id) WHERE order_id IS NOT NULL;
CREATE INDEX idx_settlement_obligation_item   ON commerce.settlement_obligation (order_item_id) WHERE order_item_id IS NOT NULL;
CREATE INDEX idx_settlement_obligation_vref   ON commerce.settlement_obligation (vendor_refund_id) WHERE vendor_refund_id IS NOT NULL;
CREATE INDEX idx_credit_ledger_order          ON commerce.credit_ledger (order_id) WHERE order_id IS NOT NULL;
CREATE INDEX idx_order_promo_code             ON commerce."order" (promo_code) WHERE promo_code IS NOT NULL;
CREATE INDEX idx_promo_code_owner             ON commerce.promo_code (owner_applicant_id) WHERE owner_applicant_id IS NOT NULL;
CREATE INDEX idx_order_beta_active            ON commerce."order" (status) WHERE founding_beta_applied = true;
-- All 8 FK/scan indexes for A3 / F-4 MUST be non-partial so PG FK cascades and D3b scans always use them:
CREATE INDEX idx_order_item_order             ON commerce.order_item (order_id);
CREATE INDEX idx_application_order            ON apps.application (order_id);
CREATE INDEX idx_parent_pay_link_order        ON commerce.parent_pay_link (order_id);
CREATE INDEX idx_due_timer_target_all         ON apps.due_timer (target_id);
CREATE INDEX idx_attestation_log_order        ON compliance.checkout_attestation_log (order_id);
CREATE INDEX idx_vat_evidence_order           ON compliance.non_eu_vat_evidence (order_id);
CREATE INDEX idx_order_quote                  ON commerce."order" (quote_id);
CREATE INDEX idx_quote_applicant              ON commerce.quote (applicant_id);

-- 1b. R-2 / R-6 / R-11 / M-s: Append-only manual resolution audit log under separate NOLOGIN ops_admin role (ZERO IBAN/email PII!)
CREATE TABLE commerce.settlement_resolution_audit (
  id                           uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  obligation_id                uuid NOT NULL REFERENCES commerce.settlement_obligation(id) ON DELETE RESTRICT,
  action                       text NOT NULL CHECK (action IN ('CLAIM','ABORT_CLAIM','SETTLE')),
  operator_id                  text NOT NULL CHECK (operator_id ~ '^[a-z0-9][a-z0-9._-]{2,63}$'),
  resolution                   text CHECK (
                                 (action IN ('CLAIM','ABORT_CLAIM') AND resolution IS NULL)
                                 OR (action = 'SETTLE' AND resolution IN (
                                   'PAID_MANUALLY','SETTLED_VIA_CHARGEBACK','DISPUTE_WON_REFUND_ISSUED',
                                   'UNKNOWN_ORDER_REFUNDED','UNKNOWN_ORDER_RETAINED'))),
  external_ref                 text CHECK (
                                 (action IN ('CLAIM','ABORT_CLAIM') AND external_ref IS NULL)
                                 OR (action = 'SETTLE'
                                     AND external_ref ~ '^(wise:[0-9]{6,32}|lhv:[A-Za-z0-9_-]{6,64}|re_[A-Za-z0-9]{8,64}|dp_[A-Za-z0-9]{8,64}|pi_[A-Za-z0-9]{8,64})$'
                                     AND pg_catalog.split_part(external_ref, ':', 2) !~* '^[a-z]{2}[0-9]{2}[a-z0-9]{11,30}$')),
  note_code                    text NOT NULL CHECK (note_code IN (
                                 'CLAIM_FOR_WIRE_EXECUTION','CLAIM_RELEASED_BY_OPERATOR','BANK_TRANSFER_CONFIRMED_BY_FINANCE',
                                 'STRIPE_REFUND_CONFIRMED_ON_DASHBOARD','CHARGEBACK_LOSS_ACCEPTED','DUPLICATE_OR_TEST_UNKNOWN_ORDER')),
  ticket_ref                   text CHECK (ticket_ref IS NULL OR ticket_ref ~ '^OPS-[0-9]{1,8}$'),
  payee_verified_same_as_payer boolean NOT NULL DEFAULT false CHECK (
                                 resolution IS DISTINCT FROM 'PAID_MANUALLY' OR payee_verified_same_as_payer = true),
  created_at                   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_settlement_res_audit_ob ON commerce.settlement_resolution_audit (obligation_id);

CREATE OR REPLACE FUNCTION commerce.forbid_audit_mutation()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, commerce, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'RESOLUTION_AUDIT_APPEND_ONLY' USING ERRCODE = '42501';
END $$;
CREATE TRIGGER trg_res_audit_no_mut   BEFORE UPDATE OR DELETE ON commerce.settlement_resolution_audit FOR EACH ROW EXECUTE FUNCTION commerce.forbid_audit_mutation();
CREATE TRIGGER trg_res_audit_no_trunc BEFORE TRUNCATE ON commerce.settlement_resolution_audit FOR EACH STATEMENT EXECUTE FUNCTION commerce.forbid_audit_mutation();

CREATE OR REPLACE FUNCTION commerce.guard_obligation_ops_resolution()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, commerce, pg_temp AS $$
BEGIN
  IF OLD.ops_resolution IS NOT NULL AND OLD.ops_resolution <> 'CLAIM_IN_PROGRESS' THEN
    IF NEW.status IS DISTINCT FROM OLD.status OR NEW.ops_resolution IS DISTINCT FROM OLD.ops_resolution THEN
      RAISE EXCEPTION 'OBLIGATION_OPS_RESOLVED_IMMUTABLE' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF NEW.ops_resolution IS DISTINCT FROM OLD.ops_resolution THEN
    IF NOT EXISTS (
      SELECT 1 FROM commerce.settlement_resolution_audit a
       WHERE a.obligation_id = NEW.id
         AND a.created_at = now()
         AND ((NEW.ops_resolution = 'CLAIM_IN_PROGRESS' AND a.action = 'CLAIM')
              OR (OLD.ops_resolution = 'CLAIM_IN_PROGRESS' AND NEW.ops_resolution IS NULL AND a.action = 'ABORT_CLAIM')
              OR (NEW.ops_resolution IS NOT NULL AND NEW.ops_resolution <> 'CLAIM_IN_PROGRESS' AND a.action = 'SETTLE' AND a.resolution = NEW.ops_resolution))
    ) THEN
      RAISE EXCEPTION 'OPS_RESOLUTION_AUDIT_REQUIRED' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_obligation_ops_res_guard
  BEFORE UPDATE ON commerce.settlement_obligation
  FOR EACH ROW EXECUTE FUNCTION commerce.guard_obligation_ops_resolution();

-- 2. A3(a): Promo-code owner erasure without violating PEER_REFERRAL invariant
ALTER TABLE commerce.promo_code ADD COLUMN IF NOT EXISTS owner_erased_at timestamptz;
ALTER TABLE commerce.promo_code DROP CONSTRAINT IF EXISTS promo_code_check;
ALTER TABLE commerce.promo_code ADD CONSTRAINT chk_promo_code_owner CHECK (
  (kind = 'PEER_REFERRAL' AND ((owner_applicant_id IS NOT NULL) <> (owner_erased_at IS NOT NULL)))
  OR (kind <> 'PEER_REFERRAL' AND owner_applicant_id IS NULL AND owner_erased_at IS NULL)
);

CREATE OR REPLACE FUNCTION identity.erase_applicant_promo_codes_before_delete()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, commerce, pg_temp AS $$
BEGIN
  DELETE FROM commerce.promo_code p
   WHERE p.owner_applicant_id = OLD.id
     AND NOT EXISTS (SELECT 1 FROM commerce."order" o WHERE o.promo_code = p.code);
  UPDATE commerce.promo_code
     SET owner_applicant_id = NULL, owner_erased_at = now(), active = false
   WHERE owner_applicant_id = OLD.id;
  RETURN OLD;
END $$;
REVOKE ALL ON FUNCTION identity.erase_applicant_promo_codes_before_delete() FROM PUBLIC;
CREATE TRIGGER trg_applicant_promo_erasure
  BEFORE DELETE ON identity.applicant
  FOR EACH ROW EXECUTE FUNCTION identity.erase_applicant_promo_codes_before_delete();

-- 3. A3(b), ops_admin grants, payer/snapshot columns & NEW-2 true-NULL minor guardian erasure on U-2
ALTER TABLE commerce.credit_ledger DROP CONSTRAINT IF EXISTS credit_ledger_order_id_fkey;
ALTER TABLE commerce.credit_ledger ADD CONSTRAINT credit_ledger_order_id_fkey
  FOREIGN KEY (order_id) REFERENCES commerce."order"(id) ON DELETE RESTRICT;
ALTER TABLE commerce.credit_ledger DROP CONSTRAINT IF EXISTS credit_ledger_order_item_id_fkey;
ALTER TABLE commerce.credit_ledger ADD CONSTRAINT credit_ledger_order_item_id_fkey
  FOREIGN KEY (order_item_id) REFERENCES commerce.order_item(id) ON DELETE RESTRICT;
REVOKE DELETE, TRUNCATE ON commerce."order", commerce.order_item, commerce.settlement_obligation FROM app_core, PUBLIC;
GRANT SELECT, INSERT, UPDATE ON commerce.settlement_obligation TO app_core;

GRANT ops_admin TO CURRENT_USER;
GRANT USAGE ON SCHEMA commerce, apps TO ops_admin;
GRANT SELECT, INSERT ON commerce.settlement_resolution_audit TO ops_admin;
GRANT SELECT ON commerce.settlement_resolution_audit TO app_core;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON commerce.settlement_resolution_audit FROM app_core, PUBLIC;
GRANT SELECT, UPDATE ON commerce.settlement_obligation, commerce."order", commerce.order_item TO ops_admin;
GRANT SELECT, INSERT, UPDATE ON apps.due_timer TO ops_admin;

ALTER TABLE commerce."order"
  ADD COLUMN IF NOT EXISTS payer_email text,
  ADD COLUMN IF NOT EXISTS card_bin_country char(2),
  ADD COLUMN IF NOT EXISTS receipt_snapshot_json jsonb;
ALTER TABLE commerce."order" DROP CONSTRAINT IF EXISTS order_check2;
ALTER TABLE commerce."order" ADD CONSTRAINT order_check2 CHECK (
  status <> 'PAID'
  OR NOT requires_guardian
  OR applicant_id IS NULL
  OR (guardian_name IS NOT NULL AND guardian_email IS NOT NULL)
);

-- 4. A5 + B1–B4 + Q1: Cumulative swap entitlement, promo-credit basis & multi-leg card refund check
ALTER TABLE commerce.order_item
  ADD COLUMN IF NOT EXISTS entitled_value_eur_cents bigint,
  ADD COLUMN IF NOT EXISTS promo_credit_backed_eur_cents bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS source_payment_legs_json jsonb NOT NULL DEFAULT '[]'::jsonb;
UPDATE commerce.order_item
   SET entitled_value_eur_cents = GREATEST(effective_cash_eur_cents, refunded_eur_cents)
 WHERE entitled_value_eur_cents IS NULL;
ALTER TABLE commerce.order_item
  ALTER COLUMN entitled_value_eur_cents SET NOT NULL,
  ADD CONSTRAINT chk_entitled_value_nonneg CHECK (entitled_value_eur_cents >= 0),
  ADD CONSTRAINT chk_promo_backed_bounds CHECK (promo_credit_backed_eur_cents >= 0 AND promo_credit_backed_eur_cents <= entitled_value_eur_cents);
ALTER TABLE commerce.order_item DROP CONSTRAINT IF EXISTS order_item_check1;
ALTER TABLE commerce.order_item ADD CONSTRAINT chk_refunded_le_entitled
  CHECK (refunded_eur_cents >= 0 AND refunded_eur_cents <= entitled_value_eur_cents);
ALTER TABLE commerce.order_item DROP CONSTRAINT IF EXISTS order_item_item_status_check;
ALTER TABLE commerce.order_item ADD CONSTRAINT order_item_item_status_check CHECK (item_status IN (
  'ACTIVE','SWAPPED_PRE_PREFILL','CREDITED_INELIGIBLE','REFUND_PENDING','REFUNDED'
));

-- 5. F7 / M-11 / l-5 / M-n / R-14: Hold-duration-bounded (+45d cap) credit expiry tolling, UNPAID_RELEASE_ONLY SQL lock, & capped dispute clawback
CREATE OR REPLACE FUNCTION commerce.credit_before_insert_guard()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, commerce, pg_temp AS $$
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

CREATE OR REPLACE FUNCTION commerce.credit_release_for_order(p_order_id uuid)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, commerce, pg_temp AS $$
DECLARE
  v_order commerce."order"%ROWTYPE;
  r commerce.credit_ledger%ROWTYPE;
  v_count integer := 0;
  v_next_status text;
  v_reason text;
BEGIN
  SELECT * INTO v_order FROM commerce."order" WHERE id = p_order_id FOR SHARE;
  IF NOT FOUND OR v_order.status NOT IN ('PENDING_PAYMENT','PENDING_PARENT','CANCELLED') THEN
    RAISE EXCEPTION 'UNPAID_RELEASE_ONLY' USING ERRCODE = '42501';
  END IF;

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

CREATE OR REPLACE FUNCTION commerce.credit_release_after_refund(p_order_id uuid)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, commerce, pg_temp AS $$
DECLARE
  v_order commerce."order"%ROWTYPE;
  v_root  commerce.credit_ledger%ROWTYPE;
  r       commerce.credit_ledger%ROWTYPE;
  v_held  interval;
  v_exp   timestamptz;
  v_next  text;
  v_rsn   text;
  v_count integer := 0;
BEGIN
  SELECT * INTO v_order FROM commerce."order" WHERE id = p_order_id FOR SHARE;
  IF NOT FOUND OR v_order.status <> 'FAILED' OR v_order.provider_payment_intent_id IS NULL
     OR NOT EXISTS (
       SELECT 1 FROM commerce.settlement_obligation s
        WHERE s.order_id = v_order.id
          AND s.payment_intent_id = v_order.provider_payment_intent_id
          AND s.kind = 'FULL_REFUND'
          AND s.status = 'SUCCEEDED'
     ) THEN
    RAISE EXCEPTION 'REFUND_RELEASE_PRECONDITION_FAILED' USING ERRCODE = '42501';
  END IF;

  FOR r IN
    SELECT h.* FROM commerce.credit_head h
     WHERE h.order_id = p_order_id AND h.status = 'RESERVED'
     ORDER BY h.id
  LOOP
    SELECT * INTO v_root FROM commerce.credit_ledger WHERE id = r.root_id;
    v_held := GREATEST(INTERVAL '0 seconds', now() - r.created_at);
    v_exp  := LEAST(
      v_root.expires_at + INTERVAL '45 days',
      CASE WHEN v_held >= INTERVAL '1 hour'
           THEN GREATEST(r.expires_at + v_held, now() + INTERVAL '24 hours')
           ELSE r.expires_at + v_held END
    );
    IF now() >= v_exp THEN
      v_next := 'EXPIRED';
      v_rsn  := 'EXPIRY';
      v_exp  := r.expires_at;
    ELSE
      v_next := 'AVAILABLE';
      v_rsn  := 'RESERVATION_RELEASED';
    END IF;
    INSERT INTO commerce.credit_ledger (
      id, applicant_id, credit_type, status, amount_eur_cents, root_id, supersedes_id,
      season_code, reason_code, order_id, expires_at
    ) VALUES (
      pg_catalog.gen_random_uuid(), r.applicant_id, r.credit_type, v_next, r.amount_eur_cents,
      r.root_id, r.id, r.season_code, v_rsn, p_order_id, v_exp
    );
    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END $$;
REVOKE ALL ON FUNCTION commerce.credit_release_after_refund(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commerce.credit_release_after_refund(uuid) TO app_core, ops_admin;

CREATE OR REPLACE FUNCTION commerce.credit_clawback_up_to(
  p_head_id uuid, p_claw_id uuid, p_remainder_id uuid, p_cap_cents bigint, p_justification text
) RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, commerce, pg_temp AS $$
DECLARE
  v_head commerce.credit_ledger%ROWTYPE;
  v_take bigint;
BEGIN
  IF p_cap_cents <= 0 THEN
    RAISE EXCEPTION 'INVALID_CLAWBACK_CAP' USING ERRCODE = '23514';
  END IF;
  SELECT * INTO v_head FROM commerce.credit_ledger WHERE id = p_head_id FOR UPDATE;
  IF NOT FOUND OR v_head.status <> 'AVAILABLE' THEN
    RAISE EXCEPTION 'CREDIT_HEAD_NOT_AVAILABLE' USING ERRCODE = '23514';
  END IF;
  v_take := LEAST(v_head.amount_eur_cents, p_cap_cents);

  INSERT INTO commerce.credit_ledger (
    id, applicant_id, credit_type, status, amount_eur_cents, root_id, supersedes_id,
    season_code, reason_code, justification, order_id, order_item_id, expires_at
  ) VALUES (
    p_claw_id, v_head.applicant_id, v_head.credit_type, 'CLAWED_BACK', v_take,
    v_head.root_id, v_head.id, v_head.season_code, 'OPS_CORRECTION', p_justification,
    v_head.order_id, v_head.order_item_id, v_head.expires_at
  );

  IF v_take < v_head.amount_eur_cents THEN
    IF p_remainder_id IS NULL THEN
      RAISE EXCEPTION 'REMAINDER_ID_REQUIRED_ON_SPLIT' USING ERRCODE = '23514';
    END IF;
    INSERT INTO commerce.credit_ledger (
      id, applicant_id, credit_type, status, amount_eur_cents, root_id, split_from_id,
      season_code, reason_code, order_id, order_item_id, expires_at
    ) VALUES (
      p_remainder_id, v_head.applicant_id, v_head.credit_type, 'AVAILABLE', v_head.amount_eur_cents - v_take,
      v_head.root_id, v_head.id, v_head.season_code, 'PARTIAL_REMAINDER',
      v_head.order_id, v_head.order_item_id, v_head.expires_at
    );
  END IF;
  RETURN v_take;
END $$;
REVOKE ALL ON FUNCTION commerce.credit_clawback_up_to(uuid, uuid, uuid, bigint, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commerce.credit_clawback_up_to(uuid, uuid, uuid, bigint, text) TO app_core;

-- 6. B16, L2 (GDPR Art. 12(3) sticky clock), L5 (orphan VAT-evidence redaction) & A10
ALTER TABLE identity.applicant
  ADD COLUMN IF NOT EXISTS deletion_requested_at timestamptz,
  ADD COLUMN IF NOT EXISTS first_deletion_requested_at timestamptz;

CREATE TABLE compliance.applicant_vat_evidence_link (
  evidence_id   uuid PRIMARY KEY REFERENCES compliance.non_eu_vat_evidence(id) ON DELETE RESTRICT,
  applicant_id  uuid NOT NULL REFERENCES identity.applicant(id) ON DELETE CASCADE
);
CREATE INDEX idx_vat_evidence_link_applicant ON compliance.applicant_vat_evidence_link (applicant_id);
GRANT SELECT, INSERT ON compliance.applicant_vat_evidence_link TO app_core;
REVOKE UPDATE, DELETE, TRUNCATE ON compliance.applicant_vat_evidence_link FROM app_core, PUBLIC;

REVOKE EXECUTE ON FUNCTION compliance.redact_order_pii(uuid, text) FROM app_core;

CREATE OR REPLACE FUNCTION compliance.redact_for_account_delete(p_applicant_id uuid)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, compliance, commerce, identity, pg_temp AS $$
DECLARE
  v_req timestamptz;
  r record;
  v_total integer := 0;
BEGIN
  SELECT deletion_requested_at INTO v_req FROM identity.applicant WHERE id = p_applicant_id;
  IF v_req IS NULL THEN
    RAISE EXCEPTION 'ACCOUNT_DELETE_NOT_IN_PROGRESS' USING ERRCODE = '42501';
  END IF;
  FOR r IN SELECT id FROM commerce."order" WHERE applicant_id = p_applicant_id LOOP
    v_total := v_total + compliance.redact_order_pii(r.id, 'U2_ACCOUNT_DELETE');
  END LOOP;
  FOR r IN
    SELECT e.id
      FROM compliance.applicant_vat_evidence_link l
      JOIN compliance.non_eu_vat_evidence e ON e.id = l.evidence_id
     WHERE l.applicant_id = p_applicant_id AND e.redacted_at IS NULL
  LOOP
    INSERT INTO compliance.privileged_redaction_guard (table_name, row_id)
    VALUES ('non_eu_vat_evidence', r.id) ON CONFLICT DO NOTHING;
    UPDATE compliance.non_eu_vat_evidence
       SET client_ip = NULL, redacted_at = now(), redaction_reason = 'U2_ACCOUNT_DELETE'
     WHERE id = r.id;
    DELETE FROM compliance.privileged_redaction_guard WHERE table_name = 'non_eu_vat_evidence' AND row_id = r.id;
    v_total := v_total + 1;
  END LOOP;
  RETURN v_total;
END $$;
REVOKE ALL ON FUNCTION compliance.redact_for_account_delete(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION compliance.redact_for_account_delete(uuid) TO app_core;

-- migrate:down
DO $$
BEGIN
  IF EXISTS (
       SELECT 1 FROM commerce.settlement_obligation
        WHERE status <> 'SUCCEEDED'
           OR (kind IN ('FULL_REFUND','PARTIAL_REFUND') AND vendor_refund_id IS NOT NULL AND ops_resolution IS NULL AND first_succeeded_at > now() - INTERVAL '35 days')
     )
     OR EXISTS (SELECT 1 FROM commerce.settlement_resolution_audit)
     OR EXISTS (
       SELECT 1 FROM commerce.order_item
        WHERE item_status = 'REFUND_PENDING'
           OR refunded_eur_cents > effective_cash_eur_cents
           OR entitled_value_eur_cents <> effective_cash_eur_cents
           OR promo_credit_backed_eur_cents <> 0
           OR source_payment_legs_json <> '[]'::jsonb
     )
     OR EXISTS (SELECT 1 FROM identity.applicant WHERE deletion_requested_at IS NOT NULL OR first_deletion_requested_at IS NOT NULL)
     OR EXISTS (SELECT 1 FROM compliance.applicant_vat_evidence_link l JOIN compliance.non_eu_vat_evidence e ON e.id = l.evidence_id WHERE e.redacted_at IS NULL)
     OR EXISTS (SELECT 1 FROM commerce.promo_code p WHERE p.owner_erased_at IS NOT NULL AND EXISTS (SELECT 1 FROM commerce."order" o WHERE o.promo_code = p.code))
     OR EXISTS (SELECT 1 FROM commerce."order" WHERE card_bin_country IS NOT NULL)
     OR EXISTS (SELECT 1 FROM commerce."order" WHERE status = 'PAID' AND requires_guardian AND (guardian_name IS NULL OR guardian_email IS NULL)) THEN
    RAISE EXCEPTION 'MIGRATION_0006_DOWN_UNSAFE_DATA_PRESENT' USING ERRCODE = '23514';
  END IF;
END $$;

GRANT EXECUTE ON FUNCTION compliance.redact_order_pii(uuid, text) TO app_core;
DROP FUNCTION IF EXISTS compliance.redact_for_account_delete(uuid);
DROP TABLE IF EXISTS compliance.applicant_vat_evidence_link;
ALTER TABLE identity.applicant
  DROP COLUMN IF EXISTS first_deletion_requested_at,
  DROP COLUMN IF EXISTS deletion_requested_at;
DROP FUNCTION IF EXISTS commerce.credit_clawback_up_to(uuid, uuid, uuid, bigint, text);
DROP FUNCTION IF EXISTS commerce.credit_release_after_refund(uuid);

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

ALTER TABLE commerce.order_item DROP CONSTRAINT IF EXISTS order_item_item_status_check;
ALTER TABLE commerce.order_item ADD CONSTRAINT order_item_item_status_check CHECK (item_status IN (
  'ACTIVE','SWAPPED_PRE_PREFILL','CREDITED_INELIGIBLE','REFUNDED'
));
ALTER TABLE commerce.order_item DROP CONSTRAINT IF EXISTS chk_refunded_le_entitled;
ALTER TABLE commerce.order_item ADD CONSTRAINT order_item_check1
  CHECK (refunded_eur_cents >= 0 AND refunded_eur_cents <= effective_cash_eur_cents);
ALTER TABLE commerce.order_item
  DROP CONSTRAINT IF EXISTS chk_promo_backed_bounds,
  DROP CONSTRAINT IF EXISTS chk_entitled_value_nonneg,
  DROP COLUMN IF EXISTS source_payment_legs_json,
  DROP COLUMN IF EXISTS promo_credit_backed_eur_cents,
  DROP COLUMN IF EXISTS entitled_value_eur_cents;
ALTER TABLE commerce."order" DROP CONSTRAINT IF EXISTS order_check2;
ALTER TABLE commerce."order" ADD CONSTRAINT order_check2 CHECK (
  status <> 'PAID' OR NOT requires_guardian OR (guardian_name IS NOT NULL AND guardian_email IS NOT NULL)
);
ALTER TABLE commerce."order"
  DROP COLUMN IF EXISTS receipt_snapshot_json,
  DROP COLUMN IF EXISTS card_bin_country,
  DROP COLUMN IF EXISTS payer_email;
REVOKE SELECT, INSERT, UPDATE ON apps.due_timer FROM ops_admin;
REVOKE SELECT, UPDATE ON commerce.settlement_obligation, commerce."order", commerce.order_item FROM ops_admin;
REVOKE ALL ON commerce.settlement_resolution_audit FROM ops_admin, app_core;
REVOKE USAGE ON SCHEMA commerce, apps FROM ops_admin;
GRANT DELETE ON commerce."order", commerce.order_item TO app_core;
ALTER TABLE commerce.credit_ledger DROP CONSTRAINT IF EXISTS credit_ledger_order_item_id_fkey;
ALTER TABLE commerce.credit_ledger ADD CONSTRAINT credit_ledger_order_item_id_fkey
  FOREIGN KEY (order_item_id) REFERENCES commerce.order_item(id) ON DELETE SET NULL;
ALTER TABLE commerce.credit_ledger DROP CONSTRAINT IF EXISTS credit_ledger_order_id_fkey;
ALTER TABLE commerce.credit_ledger ADD CONSTRAINT credit_ledger_order_id_fkey
  FOREIGN KEY (order_id) REFERENCES commerce."order"(id) ON DELETE SET NULL;
DROP TRIGGER IF EXISTS trg_applicant_promo_erasure ON identity.applicant;
DROP FUNCTION IF EXISTS identity.erase_applicant_promo_codes_before_delete();
ALTER TABLE commerce.promo_code DROP CONSTRAINT IF EXISTS chk_promo_code_owner;
DELETE FROM commerce.promo_code WHERE owner_erased_at IS NOT NULL;
ALTER TABLE commerce.promo_code ADD CONSTRAINT promo_code_check CHECK ((kind = 'PEER_REFERRAL') = (owner_applicant_id IS NOT NULL));
ALTER TABLE commerce.promo_code DROP COLUMN IF EXISTS owner_erased_at;
DROP TRIGGER IF EXISTS trg_obligation_ops_res_guard ON commerce.settlement_obligation;
DROP FUNCTION IF EXISTS commerce.guard_obligation_ops_resolution();
DROP TABLE IF EXISTS commerce.settlement_resolution_audit;
DROP FUNCTION IF EXISTS commerce.forbid_audit_mutation();
DROP INDEX IF EXISTS commerce.idx_quote_applicant;
DROP INDEX IF EXISTS commerce.idx_order_quote;
DROP INDEX IF EXISTS compliance.idx_vat_evidence_order;
DROP INDEX IF EXISTS compliance.idx_attestation_log_order;
DROP INDEX IF EXISTS apps.idx_due_timer_target_all;
DROP INDEX IF EXISTS commerce.idx_parent_pay_link_order;
DROP INDEX IF EXISTS apps.idx_application_order;
DROP INDEX IF EXISTS commerce.idx_order_item_order;
DROP INDEX IF EXISTS commerce.idx_order_beta_active;
DROP INDEX IF EXISTS commerce.idx_promo_code_owner;
DROP INDEX IF EXISTS commerce.idx_order_promo_code;
DROP INDEX IF EXISTS commerce.idx_credit_ledger_order;
DROP TABLE IF EXISTS commerce.settlement_obligation;
DELETE FROM apps.due_timer WHERE kind = 'COMMERCE_DRIVE';
ALTER TABLE apps.due_timer DROP CONSTRAINT IF EXISTS due_timer_kind_check;
ALTER TABLE apps.due_timer ADD CONSTRAINT due_timer_kind_check CHECK (kind IN (
  'ORDER_PAYMENT_WINDOW','PARENT_LINK_EXPIRY','REWARD_VEST_72H',
  'SCENARIO_A_REMINDER_48H','CREDIT_EXPIRY','DISPUTE_REVIEW_20H',
  'PORTAL_CHECK_7D','DEADLINE_14D','DEADLINE_72H','APP_DEADLINE'
));
DROP TABLE IF EXISTS commerce.settlement_mutex;
ALTER ROLE app_core RESET idle_in_transaction_session_timeout;
