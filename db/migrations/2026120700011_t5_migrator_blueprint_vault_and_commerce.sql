-- migrate:up
-- ENG-T5 M-A (+ TECH_CONSULT-9 section D deltas). Migrations 0001-0010 are frozen; this one only adds and re-owns.

-- 1. A6: non-superuser NOLOGIN `migrator` owns every app object from here on. The dbmate (superuser) session only
--    re-owns the 0001-0010 objects and then runs ALL T5 DDL as `migrator` (SET LOCAL ROLE below).
DO $$
DECLARE
  v_schema text;
  r record;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'migrator') THEN
    CREATE ROLE migrator NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  ELSIF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'migrator' AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION 'MIGRATOR_ROLE_MUST_NOT_BE_SUPERUSER' USING ERRCODE = '42501';
  END IF;

  EXECUTE pg_catalog.format('GRANT migrator TO %I', CURRENT_USER);
  EXECUTE pg_catalog.format('GRANT CREATE ON DATABASE %I TO migrator', pg_catalog.current_database());

  FOR v_schema IN
    SELECT unnest(ARRAY['wiki','econ','identity','intake','matching','commerce','compliance','apps'])
  LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = v_schema AND pg_catalog.pg_get_userbyid(nspowner) <> 'migrator') THEN
      EXECUTE pg_catalog.format('ALTER SCHEMA %I OWNER TO migrator', v_schema);
    END IF;

    FOR r IN
      SELECT c.relkind, c.relname
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = v_schema
         AND c.relkind IN ('r','p','v','m','S')
         AND pg_catalog.pg_get_userbyid(c.relowner) <> 'migrator'
         -- L6: a sequence owned by a column (serial / identity) follows its table and cannot be re-owned alone
         AND NOT (c.relkind = 'S' AND EXISTS (
               SELECT 1 FROM pg_catalog.pg_depend d
                WHERE d.objid = c.oid AND d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass
                  AND d.deptype IN ('a','i')))
       ORDER BY CASE c.relkind WHEN 'r' THEN 1 WHEN 'p' THEN 2 WHEN 'S' THEN 3 ELSE 4 END, c.relname
    LOOP
      IF r.relkind IN ('r','p') THEN
        EXECUTE pg_catalog.format('ALTER TABLE %I.%I OWNER TO migrator', v_schema, r.relname);
      ELSIF r.relkind = 'v' THEN
        EXECUTE pg_catalog.format('ALTER VIEW %I.%I OWNER TO migrator', v_schema, r.relname);
      ELSIF r.relkind = 'm' THEN
        EXECUTE pg_catalog.format('ALTER MATERIALIZED VIEW %I.%I OWNER TO migrator', v_schema, r.relname);
      ELSIF r.relkind = 'S' THEN
        EXECUTE pg_catalog.format('ALTER SEQUENCE %I.%I OWNER TO migrator', v_schema, r.relname);
      END IF;
    END LOOP;

    FOR r IN
      SELECT p.oid::pg_catalog.regprocedure AS sig, p.prokind
        FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = v_schema
         AND pg_catalog.pg_get_userbyid(p.proowner) <> 'migrator'
         AND NOT EXISTS (
           SELECT 1 FROM pg_catalog.pg_depend d
            WHERE d.objid = p.oid AND d.deptype = 'e'
         )
    LOOP
      IF r.prokind = 'p' THEN
        EXECUTE pg_catalog.format('ALTER PROCEDURE %s OWNER TO migrator', r.sig);
      ELSE
        EXECUTE pg_catalog.format('ALTER FUNCTION %s OWNER TO migrator', r.sig);
      END IF;
    END LOOP;
  END LOOP;
END $$;

-- Execute ALL T5 DDL strictly as the non-superuser `migrator` (H2: RESET ROLE is the LAST statement of this section).
SET LOCAL ROLE migrator;

-- 2. U-T4-6: strip the allowed prefix and ALL non-alphanumerics before rejecting an IBAN, across all 5 prefixes;
--    service roles can never be recorded as the login_role of a resolution.
DO $$
DECLARE v_cname text;
BEGIN
  FOR v_cname IN
    SELECT conname
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'commerce.settlement_resolution_audit'::pg_catalog.regclass
       AND contype = 'c'
       AND pg_catalog.pg_get_constraintdef(oid) LIKE '%wise:%'
  LOOP
    EXECUTE pg_catalog.format('ALTER TABLE commerce.settlement_resolution_audit DROP CONSTRAINT %I', v_cname);
  END LOOP;
END $$;

ALTER TABLE commerce.settlement_resolution_audit
  ADD CONSTRAINT chk_settlement_res_audit_external_ref CHECK (
    (action IN ('CLAIM','ABORT_CLAIM') AND external_ref IS NULL)
    OR (
      action = 'SETTLE'
      AND external_ref ~ '^(wise:[0-9]{6,32}|lhv:[A-Za-z0-9_-]{6,64}|re_[A-Za-z0-9]{8,64}|dp_[A-Za-z0-9]{8,64}|pi_[A-Za-z0-9]{8,64})$'
      AND pg_catalog.regexp_replace(
            pg_catalog.regexp_replace(external_ref, '^(wise:|lhv:|re_|dp_|pi_)', ''),
            '[^A-Za-z0-9]', '', 'g'
          ) !~* '^[a-z]{2}[0-9]{2}[a-z0-9]{11,30}$'
    )
  ),
  ADD CONSTRAINT chk_settlement_res_audit_login_role CHECK (
    login_role IS NULL OR login_role NOT IN ('app_core','wiki_writer','dbos_sys','PUBLIC')
  );

-- 3. Annex H M-14: credit_clawback_up_to acts on SWAP_CREDIT heads only (migrator-owned)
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
  IF v_head.credit_type <> 'SWAP_CREDIT' THEN
    RAISE EXCEPTION 'CLAWBACK_CAP_SWAP_CREDIT_ONLY' USING ERRCODE = '23514';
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

-- 4. CSPRNG peer-referral code: one active PEER_REFERRAL per owner; Stage 6 WORM attestation kind
CREATE UNIQUE INDEX uq_promo_code_peer_owner
  ON commerce.promo_code (owner_applicant_id)
  WHERE kind = 'PEER_REFERRAL' AND owner_applicant_id IS NOT NULL;

ALTER TABLE compliance.checkout_attestation_log DROP CONSTRAINT IF EXISTS checkout_attestation_log_kind_check;
ALTER TABLE compliance.checkout_attestation_log ADD CONSTRAINT checkout_attestation_log_kind_check
  CHECK (kind IN ('ATTESTATION','DELIVERY_PROOF','STAGE6_SUBMITTED'));

-- 5. Wiki addition: quarantine blast-radius reason code
ALTER TABLE wiki.node_revision
  ADD COLUMN quarantine_reason_code text CHECK (
    quarantine_reason_code IS NULL OR quarantine_reason_code IN (
      'QUOTE_MISSING','ENTAILMENT_FAILED','VERIFIER_DISCREPANCY','SCORE_BELOW_THRESHOLD',
      'WRONG_SEASON','EU_VS_NONEU_MISMATCH','LOCK_CONFLICT','MANUAL_QUARANTINE','OTHER'
    )
  );

-- (wiki.university.portal_url / sends_email_notifications and wiki.program_season_spec.portal_url already exist since
--  migration 0002; ENG-T5 section 2 listed them as new: spec erratum, nothing to add.)

-- 6. Blueprint compiler, slot groups and the vault (zero PII in compiled_blueprint and cdr_*)
CREATE TABLE apps.compiled_blueprint (
  id                         uuid PRIMARY KEY,
  composite_key              text NOT NULL, -- '{season}:{program_id}:{citizenship}:{diploma_origin}:{diploma_type}'
  program_season_spec_id     uuid NOT NULL REFERENCES wiki.program_season_spec(id),
  origin_equivalency_rule_id uuid NOT NULL REFERENCES wiki.origin_equivalency_rule(id),
  wiki_versions_json         jsonb NOT NULL,
  wiki_versions_hash         char(64) NOT NULL,
  payload_json               jsonb NOT NULL,
  compiled_at                timestamptz NOT NULL DEFAULT now(),
  UNIQUE (composite_key, wiki_versions_hash)
);
CREATE INDEX idx_compiled_blueprint_spec ON apps.compiled_blueprint (program_season_spec_id);
GRANT SELECT, INSERT ON apps.compiled_blueprint TO app_core;
REVOKE UPDATE, DELETE, TRUNCATE ON apps.compiled_blueprint FROM app_core, PUBLIC;

CREATE TABLE apps.slot_group (
  id                         uuid PRIMARY KEY,
  applicant_id               uuid NOT NULL REFERENCES identity.applicant(id) ON DELETE CASCADE,
  requirement_code           text NOT NULL,
  strictest_constraints_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at                 timestamptz NOT NULL DEFAULT now(),
  updated_at                 timestamptz NOT NULL DEFAULT now(),
  UNIQUE (applicant_id, requirement_code)
);
GRANT SELECT, INSERT, UPDATE, DELETE ON apps.slot_group TO app_core;

CREATE SCHEMA vault;
GRANT USAGE ON SCHEMA vault TO app_core;

CREATE TABLE vault.document (
  id                uuid PRIMARY KEY,
  applicant_id      uuid NOT NULL REFERENCES identity.applicant(id) ON DELETE CASCADE,
  slot_group_id     uuid NOT NULL REFERENCES apps.slot_group(id) ON DELETE CASCADE,
  document_type     text NOT NULL,
  -- the blob keys feed vault.blob_erasure_queue (object_key ~ '^doc/<uuid>/'): a malformed key must never reach the table,
  -- or the U-2 D3b cascade (which fires the trigger) would fail on it
  quarantine_blob   text CONSTRAINT chk_document_quarantine_key CHECK (quarantine_blob IS NULL OR quarantine_blob ~ '^doc/[0-9a-f-]{36}/'),
  clean_blob        text CONSTRAINT chk_document_clean_key      CHECK (clean_blob IS NULL      OR clean_blob      ~ '^doc/[0-9a-f-]{36}/'),
  preview_blob      text CONSTRAINT chk_document_preview_key    CHECK (preview_blob IS NULL    OR preview_blob    ~ '^doc/[0-9a-f-]{36}/'),
  sha256            char(64),
  out_sha256        char(64),
  preview_sha256    char(64),
  size_bytes        bigint NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 15728640),
  mime              text NOT NULL CHECK (mime IN ('application/pdf','image/jpeg','image/png')),
  pades_present     boolean NOT NULL DEFAULT false,
  extracted_text    text,
  validation_status text NOT NULL DEFAULT 'PENDING' CHECK (validation_status IN (
                      'PENDING','VALIDATING','VALIDATED','REJECTED','NEEDS_HUMAN_GLANCE')),
  report_json       jsonb NOT NULL DEFAULT '{}'::jsonb,
  expires_on        date,
  purge_after       timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_vault_document_applicant ON vault.document (applicant_id, validation_status);
CREATE INDEX idx_vault_document_slot      ON vault.document (slot_group_id);
CREATE INDEX idx_vault_document_purge     ON vault.document (purge_after) WHERE purge_after IS NOT NULL;
-- H5/H11: the trigger below asks "does any other document still reference this hash" on every delete
CREATE INDEX idx_vault_document_out_sha     ON vault.document (out_sha256)     WHERE out_sha256 IS NOT NULL;
CREATE INDEX idx_vault_document_preview_sha ON vault.document (preview_sha256) WHERE preview_sha256 IS NOT NULL;

-- H11: hashes only, zero PII, no document back-reference; a row dies with the LAST document that references its hash
CREATE TABLE vault.cdr_output (
  out_sha256        char(64) PRIMARY KEY,
  input_sha256      char(64) NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE vault.cdr_preview (
  preview_sha256    char(64) PRIMARY KEY,
  input_sha256      char(64) NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE vault.essay_review (
  id              uuid PRIMARY KEY,
  document_id     uuid NOT NULL REFERENCES vault.document(id) ON DELETE CASCADE,
  applicant_id    uuid NOT NULL REFERENCES identity.applicant(id) ON DELETE CASCADE,
  application_id  uuid REFERENCES apps.application(id) ON DELETE CASCADE,
  draft_sha256    char(64) NOT NULL,
  comments_json   jsonb NOT NULL,
  overall_json    jsonb NOT NULL DEFAULT '[]'::jsonb,
  prompt_version  text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_essay_review_doc         ON vault.essay_review (document_id);
CREATE INDEX idx_essay_review_applicant   ON vault.essay_review (applicant_id);
CREATE INDEX idx_essay_review_application ON vault.essay_review (application_id) WHERE application_id IS NOT NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON vault.document, vault.essay_review TO app_core;
GRANT SELECT, INSERT ON vault.cdr_output, vault.cdr_preview TO app_core;
REVOKE UPDATE, DELETE, TRUNCATE ON vault.cdr_output, vault.cdr_preview FROM app_core, PUBLIC;

-- H5 ADR-S-T5-02: transactional blob-erasure outbox. Only the SECURITY DEFINER trigger enqueues (app_core has no INSERT):
-- every path that drops a blob reference (document delete, U-2 cascade, retention purge, WF-04 quarantine cleanup)
-- therefore enqueues its object keys in the SAME transaction; the drainer deletes the objects afterwards.
CREATE TABLE vault.blob_erasure_queue (
  bucket      text NOT NULL CHECK (bucket IN ('quarantine','clean-vault')),
  object_key  text NOT NULL CHECK (object_key ~ '^doc/[0-9a-f-]{36}/'),
  not_before  timestamptz NOT NULL DEFAULT now(),
  attempts    integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  enqueued_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (bucket, object_key)
);
CREATE INDEX idx_blob_erasure_queue_due ON vault.blob_erasure_queue (not_before, enqueued_at);
GRANT SELECT, DELETE, UPDATE (attempts, not_before) ON vault.blob_erasure_queue TO app_core;

CREATE FUNCTION vault.document_blob_lifecycle() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, vault, pg_temp AS $$
DECLARE nq text; nc text; np text;
BEGIN
  IF TG_OP = 'UPDATE' THEN nq := NEW.quarantine_blob; nc := NEW.clean_blob; np := NEW.preview_blob; END IF;
  INSERT INTO vault.blob_erasure_queue (bucket, object_key, not_before)
  SELECT b.bucket, b.k, CASE WHEN b.bucket = 'quarantine' THEN now() + interval '10 minutes' ELSE now() END
    FROM (VALUES ('quarantine', OLD.quarantine_blob, nq), ('clean-vault', OLD.clean_blob, nc),
                 ('clean-vault', OLD.preview_blob, np)) AS b(bucket, k, nk)
   WHERE b.k IS NOT NULL AND b.k IS DISTINCT FROM b.nk
  ON CONFLICT (bucket, object_key) DO NOTHING;
  IF TG_OP = 'DELETE' THEN  -- H11: hash rows die with the last document that references them
    DELETE FROM vault.cdr_output c WHERE c.out_sha256 = OLD.out_sha256
       AND NOT EXISTS (SELECT 1 FROM vault.document d WHERE d.out_sha256 = OLD.out_sha256);
    DELETE FROM vault.cdr_preview c WHERE c.preview_sha256 = OLD.preview_sha256
       AND NOT EXISTS (SELECT 1 FROM vault.document d WHERE d.preview_sha256 = OLD.preview_sha256);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION vault.document_blob_lifecycle() FROM PUBLIC;
CREATE TRIGGER trg_document_blob_del AFTER DELETE ON vault.document
  FOR EACH ROW EXECUTE FUNCTION vault.document_blob_lifecycle();
CREATE TRIGGER trg_document_blob_upd AFTER UPDATE OF quarantine_blob, clean_blob, preview_blob ON vault.document
  FOR EACH ROW EXECUTE FUNCTION vault.document_blob_lifecycle();

-- M10: metering markers (written by the metering tx, counted under pg_advisory_xact_lock(hashtextextended('meter:'||applicant,0)))
CREATE TABLE vault.metered_call (
  idempotency_key text PRIMARY KEY,
  applicant_id    uuid NOT NULL REFERENCES identity.applicant(id) ON DELETE CASCADE,
  subsystem       text NOT NULL CHECK (subsystem IN ('DOC_VLM','ESSAY_REVIEW')),
  slot_group_id   uuid REFERENCES apps.slot_group(id) ON DELETE CASCADE,
  application_id  uuid REFERENCES apps.application(id) ON DELETE CASCADE,
  season_code     text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK ((subsystem = 'DOC_VLM' AND slot_group_id IS NOT NULL)
      OR (subsystem = 'ESSAY_REVIEW' AND application_id IS NOT NULL))
);
CREATE INDEX idx_metered_call_slot      ON vault.metered_call (slot_group_id) WHERE subsystem = 'DOC_VLM';
CREATE INDEX idx_metered_call_app       ON vault.metered_call (application_id) WHERE subsystem = 'ESSAY_REVIEW';
CREATE INDEX idx_metered_call_applicant ON vault.metered_call (applicant_id, season_code, subsystem);
GRANT SELECT, INSERT ON vault.metered_call TO app_core;

CREATE TABLE apps.checklist_item (
  id                 uuid PRIMARY KEY,
  application_id     uuid NOT NULL REFERENCES apps.application(id) ON DELETE CASCADE,
  slot_group_id      uuid NOT NULL REFERENCES apps.slot_group(id) ON DELETE CASCADE,
  requirement_code   text NOT NULL,
  is_mandatory       boolean NOT NULL DEFAULT true,
  constraints_json   jsonb NOT NULL DEFAULT '{}'::jsonb,
  linked_document_id uuid REFERENCES vault.document(id) ON DELETE SET NULL,
  status             text NOT NULL DEFAULT 'MISSING' CHECK (status IN (
                       'MISSING','NEEDS_REVISION','VALIDATED','WAIVED')),
  due_at             timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (application_id, requirement_code)
);
CREATE INDEX idx_checklist_item_slot_group ON apps.checklist_item (slot_group_id);
CREATE INDEX idx_checklist_item_doc        ON apps.checklist_item (linked_document_id) WHERE linked_document_id IS NOT NULL;
GRANT SELECT, INSERT, UPDATE, DELETE ON apps.checklist_item TO app_core;

-- H4 ADR-S-T5-01: core-owned, PII-free inbox that only the wiki-curator reads (core never writes into wiki/dbos)
CREATE TABLE apps.wiki_verify_request (
  layer            text NOT NULL CHECK (layer IN ('COUNTRY','CITY','ORIGIN_EQUIVALENCY','UNIVERSITY','HOUSING','PROGRAM_SPEC')),
  node_key         text NOT NULL,
  season           text NOT NULL,
  expected_version integer NOT NULL CHECK (expected_version >= 1),
  requested_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (layer, node_key, season, expected_version)
);
CREATE INDEX idx_wiki_verify_request_requested ON apps.wiki_verify_request (requested_at);
GRANT SELECT, INSERT, DELETE ON apps.wiki_verify_request TO app_core;
GRANT USAGE ON SCHEMA apps TO wiki_writer;
GRANT SELECT ON apps.wiki_verify_request TO wiki_writer;

-- 7. apps.application: Stage 4 blueprint + PII-free profile snapshot + Stage 6 pack + reminders
ALTER TABLE apps.application
  ADD COLUMN compiled_blueprint_id         uuid REFERENCES apps.compiled_blueprint(id) ON DELETE RESTRICT,
  ADD COLUMN eligibility_verdict           text CHECK (eligibility_verdict IS NULL OR eligibility_verdict IN ('ELIGIBLE','ELIGIBLE_WITH_CONDITIONS','INELIGIBLE')),
  ADD COLUMN matched_profile_snapshot_json jsonb,
  ADD COLUMN portal_url                    text,
  ADD COLUMN sends_email_notifications     boolean NOT NULL DEFAULT true,
  ADD COLUMN official_deadline_at          timestamptz,
  ADD COLUMN receipt_document_id           uuid REFERENCES vault.document(id) ON DELETE SET NULL,
  ADD COLUMN portal_reminders_enabled      boolean NOT NULL DEFAULT true,
  ADD COLUMN next_portal_reminder_at       timestamptz,
  ADD COLUMN decision_outcome              text CHECK (decision_outcome IS NULL OR decision_outcome IN ('ACCEPTED','REJECTED','WAITLISTED','WITHDRAWN')),
  ADD COLUMN decided_at                    timestamptz,
  ADD COLUMN state_version                 integer NOT NULL DEFAULT 1 CHECK (state_version >= 1),
  -- TECH_CONSULT-10 M-3: WF-02 runs as `blueprint:{application_id}:{attempt}`; only an Ops re-resolve raises the attempt
  ADD COLUMN blueprint_attempt             integer NOT NULL DEFAULT 1 CHECK (blueprint_attempt >= 1),
  -- WF-02 verdict detail (rule / condition codes only, no PII): the Scenario A notice and the checklist UI read it
  ADD COLUMN eligibility_reasons_json      jsonb;
CREATE INDEX idx_application_blueprint   ON apps.application (compiled_blueprint_id) WHERE compiled_blueprint_id IS NOT NULL;
CREATE INDEX idx_application_receipt_doc ON apps.application (receipt_document_id) WHERE receipt_document_id IS NOT NULL;
-- H11: the raw reference (the column exists since 0005) is bounded here and removed by the U-2 cascade;
-- the WORM row carries a keyed digest only.
ALTER TABLE apps.application
  ADD CONSTRAINT chk_application_external_ref_len CHECK (
    external_application_ref IS NULL OR (length(external_application_ref) BETWEEN 1 AND 128));

ALTER TABLE apps.due_timer DROP CONSTRAINT IF EXISTS due_timer_kind_check;
ALTER TABLE apps.due_timer ADD CONSTRAINT due_timer_kind_check CHECK (kind IN (
  'COMMERCE_DRIVE','ORDER_PAYMENT_WINDOW','PARENT_LINK_EXPIRY','REWARD_VEST_72H',
  'SCENARIO_A_REMINDER_48H','CREDIT_EXPIRY','DISPUTE_REVIEW_20H',
  'PORTAL_CHECK_7D','DEADLINE_14D','DEADLINE_72H','APP_DEADLINE','BLUEPRINT_CONSOLIDATE_3M'
));

-- 8. SWAP_DELTA support on commerce."order" (+ M6 vat_credit_note)
ALTER TABLE commerce."order"
  ADD COLUMN order_kind                 text NOT NULL DEFAULT 'CART' CHECK (order_kind IN ('CART','SWAP_DELTA')),
  ADD COLUMN swap_from_order_item_id    uuid REFERENCES commerce.order_item(id) ON DELETE RESTRICT,
  ADD COLUMN swap_target_application_id uuid REFERENCES apps.application(id) ON DELETE SET NULL,
  ADD COLUMN vat_credit_note_eur_cents  bigint NOT NULL DEFAULT 0 CHECK (vat_credit_note_eur_cents >= 0);
ALTER TABLE commerce."order"
  ADD CONSTRAINT chk_order_swap_delta_shape CHECK (
    (order_kind = 'CART' AND swap_from_order_item_id IS NULL AND swap_target_application_id IS NULL)
    OR (order_kind = 'SWAP_DELTA' AND swap_from_order_item_id IS NOT NULL AND NOT founding_beta_applied AND promo_code IS NULL)
  ),
  ADD CONSTRAINT chk_order_vat_credit_note_le_vat CHECK (vat_credit_note_eur_cents <= vat_eur_cents);
CREATE UNIQUE INDEX uq_order_open_swap_delta_item
  ON commerce."order" (swap_from_order_item_id)
  WHERE order_kind = 'SWAP_DELTA' AND status IN ('PENDING_PAYMENT','PENDING_PARENT');
CREATE INDEX idx_order_swap_from_item  ON commerce."order" (swap_from_order_item_id) WHERE swap_from_order_item_id IS NOT NULL;
CREATE INDEX idx_order_swap_target_app ON commerce."order" (swap_target_application_id) WHERE swap_target_application_id IS NOT NULL;

-- 9. H3 lineageDisputed: remember that a chargeback (not an inquiry) ever opened on this dispute, so a later `won`
--    keeps the lineage swap-locked until the T7 Ops unlock; a first-seen `won` never activates.
ALTER TABLE commerce.settlement_obligation
  ADD COLUMN chargeback_activated_at timestamptz,
  ADD CONSTRAINT chk_so_chargeback_activated_kind CHECK (chargeback_activated_at IS NULL OR kind = 'DISPUTE');
UPDATE commerce.settlement_obligation SET chargeback_activated_at = updated_at
 WHERE kind = 'DISPUTE' AND coalesce(dispute_status, 'needs_response') IN ('needs_response','under_review','lost','won');

-- 9b. M-2 (TECH_CONSULT-10): the origin order of a lineage head, indexed (CFO guards read the heads of ONE origin order
--     under L0; a sequential scan of order_item there stalls every commerce transaction).
ALTER TABLE commerce.order_item
  ADD COLUMN origin_order_id uuid GENERATED ALWAYS AS ((source_payment_legs_json -> 0 ->> 'order_id')::uuid) STORED;
CREATE INDEX idx_order_item_origin ON commerce.order_item (origin_order_id) WHERE origin_order_id IS NOT NULL;

-- 10. M9 MRZ collision lookup, L6 pending-deletion sweep
CREATE INDEX idx_fraud_signal_mrz ON commerce.fraud_identity_signal (pepper_version, icao_mrz_hmac)
  WHERE icao_mrz_hmac IS NOT NULL;
CREATE INDEX idx_applicant_pending_deletion ON identity.applicant (first_deletion_requested_at)
  WHERE first_deletion_requested_at IS NOT NULL;

RESET ROLE;

-- migrate:down
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM apps.compiled_blueprint)
     OR EXISTS (SELECT 1 FROM apps.checklist_item)
     OR EXISTS (SELECT 1 FROM apps.slot_group)
     OR EXISTS (SELECT 1 FROM apps.wiki_verify_request)
     OR EXISTS (SELECT 1 FROM vault.document)
     OR EXISTS (SELECT 1 FROM vault.cdr_output)
     OR EXISTS (SELECT 1 FROM vault.cdr_preview)
     OR EXISTS (SELECT 1 FROM vault.essay_review)
     OR EXISTS (SELECT 1 FROM vault.blob_erasure_queue)
     OR EXISTS (SELECT 1 FROM vault.metered_call)
     OR EXISTS (SELECT 1 FROM compliance.checkout_attestation_log WHERE kind = 'STAGE6_SUBMITTED')
     OR EXISTS (SELECT 1 FROM commerce."order" WHERE order_kind = 'SWAP_DELTA' OR swap_from_order_item_id IS NOT NULL
                                                   OR swap_target_application_id IS NOT NULL OR vat_credit_note_eur_cents > 0)
     OR EXISTS (SELECT 1 FROM apps.due_timer WHERE kind = 'BLUEPRINT_CONSOLIDATE_3M')
     OR EXISTS (
       SELECT 1 FROM apps.application
        WHERE compiled_blueprint_id IS NOT NULL OR eligibility_verdict IS NOT NULL
           OR matched_profile_snapshot_json IS NOT NULL OR portal_url IS NOT NULL
           OR NOT sends_email_notifications OR official_deadline_at IS NOT NULL
           OR receipt_document_id IS NOT NULL OR NOT portal_reminders_enabled
           OR next_portal_reminder_at IS NOT NULL OR decision_outcome IS NOT NULL
           OR decided_at IS NOT NULL OR state_version > 1 OR blueprint_attempt > 1
           OR eligibility_reasons_json IS NOT NULL
     )
     OR EXISTS (SELECT 1 FROM wiki.node_revision WHERE quarantine_reason_code IS NOT NULL) THEN
    RAISE EXCEPTION 'MIGRATION_0011_DOWN_UNSAFE_DATA_PRESENT' USING ERRCODE = '23514';
  END IF;
END $$;

SET LOCAL ROLE migrator;

DROP INDEX IF EXISTS commerce.idx_order_item_origin;
ALTER TABLE commerce.order_item DROP COLUMN IF EXISTS origin_order_id;

DROP INDEX IF EXISTS identity.idx_applicant_pending_deletion;
DROP INDEX IF EXISTS commerce.idx_fraud_signal_mrz;

-- chargeback_activated_at is derivable (the 0011 backfill re-derives it on the next up); no guard needed
ALTER TABLE commerce.settlement_obligation
  DROP CONSTRAINT IF EXISTS chk_so_chargeback_activated_kind,
  DROP COLUMN IF EXISTS chargeback_activated_at;

DROP INDEX IF EXISTS commerce.idx_order_swap_target_app;
DROP INDEX IF EXISTS commerce.idx_order_swap_from_item;
DROP INDEX IF EXISTS commerce.uq_order_open_swap_delta_item;
ALTER TABLE commerce."order"
  DROP CONSTRAINT IF EXISTS chk_order_vat_credit_note_le_vat,
  DROP CONSTRAINT IF EXISTS chk_order_swap_delta_shape,
  DROP COLUMN IF EXISTS vat_credit_note_eur_cents,
  DROP COLUMN IF EXISTS swap_target_application_id,
  DROP COLUMN IF EXISTS swap_from_order_item_id,
  DROP COLUMN IF EXISTS order_kind;

ALTER TABLE apps.due_timer DROP CONSTRAINT IF EXISTS due_timer_kind_check;
ALTER TABLE apps.due_timer ADD CONSTRAINT due_timer_kind_check CHECK (kind IN (
  'COMMERCE_DRIVE','ORDER_PAYMENT_WINDOW','PARENT_LINK_EXPIRY','REWARD_VEST_72H',
  'SCENARIO_A_REMINDER_48H','CREDIT_EXPIRY','DISPUTE_REVIEW_20H',
  'PORTAL_CHECK_7D','DEADLINE_14D','DEADLINE_72H','APP_DEADLINE'
));

ALTER TABLE apps.application DROP CONSTRAINT IF EXISTS chk_application_external_ref_len;
DROP INDEX IF EXISTS apps.idx_application_receipt_doc;
DROP INDEX IF EXISTS apps.idx_application_blueprint;
ALTER TABLE apps.application
  DROP COLUMN IF EXISTS eligibility_reasons_json,
  DROP COLUMN IF EXISTS blueprint_attempt,
  DROP COLUMN IF EXISTS state_version,
  DROP COLUMN IF EXISTS decided_at,
  DROP COLUMN IF EXISTS decision_outcome,
  DROP COLUMN IF EXISTS next_portal_reminder_at,
  DROP COLUMN IF EXISTS portal_reminders_enabled,
  DROP COLUMN IF EXISTS receipt_document_id,
  DROP COLUMN IF EXISTS official_deadline_at,
  DROP COLUMN IF EXISTS sends_email_notifications,
  DROP COLUMN IF EXISTS portal_url,
  DROP COLUMN IF EXISTS matched_profile_snapshot_json,
  DROP COLUMN IF EXISTS eligibility_verdict,
  DROP COLUMN IF EXISTS compiled_blueprint_id;

REVOKE USAGE ON SCHEMA apps FROM wiki_writer;
DROP TABLE IF EXISTS apps.wiki_verify_request;
DROP TABLE IF EXISTS apps.checklist_item;
DROP SCHEMA IF EXISTS vault CASCADE;
DROP TABLE IF EXISTS apps.slot_group;
DROP TABLE IF EXISTS apps.compiled_blueprint;

ALTER TABLE wiki.node_revision DROP COLUMN IF EXISTS quarantine_reason_code;

ALTER TABLE compliance.checkout_attestation_log DROP CONSTRAINT IF EXISTS checkout_attestation_log_kind_check;
ALTER TABLE compliance.checkout_attestation_log ADD CONSTRAINT checkout_attestation_log_kind_check
  CHECK (kind IN ('ATTESTATION','DELIVERY_PROOF'));

DROP INDEX IF EXISTS commerce.uq_promo_code_peer_owner;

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

ALTER TABLE commerce.settlement_resolution_audit
  DROP CONSTRAINT IF EXISTS chk_settlement_res_audit_login_role,
  DROP CONSTRAINT IF EXISTS chk_settlement_res_audit_external_ref;
ALTER TABLE commerce.settlement_resolution_audit ADD CHECK (
  (action IN ('CLAIM','ABORT_CLAIM') AND external_ref IS NULL)
  OR (action = 'SETTLE'
      AND external_ref ~ '^(wise:[0-9]{6,32}|lhv:[A-Za-z0-9_-]{6,64}|re_[A-Za-z0-9]{8,64}|dp_[A-Za-z0-9]{8,64}|pi_[A-Za-z0-9]{8,64})$'
      AND pg_catalog.split_part(external_ref, ':', 2) !~* '^[a-z]{2}[0-9]{2}[a-z0-9]{11,30}$')
);

RESET ROLE;

-- Return the 0001-0010 object ownership to the migration session user so the older down-migrations run unchanged
DO $$
DECLARE
  v_schema text;
  v_owner text := CURRENT_USER;
  r record;
BEGIN
  FOR v_schema IN
    SELECT unnest(ARRAY['wiki','econ','identity','intake','matching','commerce','compliance','apps'])
  LOOP
    FOR r IN
      SELECT p.oid::pg_catalog.regprocedure AS sig, p.prokind
        FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = v_schema
         AND pg_catalog.pg_get_userbyid(p.proowner) = 'migrator'
         AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
    LOOP
      IF r.prokind = 'p' THEN
        EXECUTE pg_catalog.format('ALTER PROCEDURE %s OWNER TO %I', r.sig, v_owner);
      ELSE
        EXECUTE pg_catalog.format('ALTER FUNCTION %s OWNER TO %I', r.sig, v_owner);
      END IF;
    END LOOP;

    FOR r IN
      SELECT c.relkind, c.relname
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = v_schema AND c.relkind IN ('r','p','v','m','S')
         AND pg_catalog.pg_get_userbyid(c.relowner) = 'migrator'
         AND NOT (c.relkind = 'S' AND EXISTS (
               SELECT 1 FROM pg_catalog.pg_depend d
                WHERE d.objid = c.oid AND d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass
                  AND d.deptype IN ('a','i')))
       ORDER BY CASE c.relkind WHEN 'r' THEN 1 WHEN 'p' THEN 2 WHEN 'S' THEN 3 ELSE 4 END, c.relname
    LOOP
      IF r.relkind IN ('r','p') THEN
        EXECUTE pg_catalog.format('ALTER TABLE %I.%I OWNER TO %I', v_schema, r.relname, v_owner);
      ELSIF r.relkind = 'v' THEN
        EXECUTE pg_catalog.format('ALTER VIEW %I.%I OWNER TO %I', v_schema, r.relname, v_owner);
      ELSIF r.relkind = 'm' THEN
        EXECUTE pg_catalog.format('ALTER MATERIALIZED VIEW %I.%I OWNER TO %I', v_schema, r.relname, v_owner);
      ELSIF r.relkind = 'S' THEN
        EXECUTE pg_catalog.format('ALTER SEQUENCE %I.%I OWNER TO %I', v_schema, r.relname, v_owner);
      END IF;
    END LOOP;

    IF EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = v_schema AND pg_catalog.pg_get_userbyid(nspowner) = 'migrator') THEN
      EXECUTE pg_catalog.format('ALTER SCHEMA %I OWNER TO %I', v_schema, v_owner);
    END IF;
  END LOOP;

  EXECUTE pg_catalog.format('REVOKE CREATE ON DATABASE %I FROM migrator', pg_catalog.current_database());
END $$;
