-- migrate:up
-- TC-20 §2/§3 as amended by TC-21 B-1..B-11 (founder overrides FO-T6-1, FO-T6-2).
SET LOCAL ROLE migrator;

-- A. Refund approval -----------------------------------------------------------------------------------------------
CREATE TABLE commerce.refund_approval_request (
  id                       uuid PRIMARY KEY,
  group_key                text NOT NULL UNIQUE CHECK (group_key ~ '^(item:[0-9a-f-]{36}|pi:pi_[A-Za-z0-9_]{1,128}|ops:[0-9a-f-]{36})$'),
  category                 text NOT NULL CHECK (category IN ('SCENARIO_A_BUYER','SCENARIO_A_AUTO_14D','PAYMENT_INTEGRITY','OPS_MANUAL')),
  order_id                 uuid NOT NULL REFERENCES commerce."order"(id),
  order_item_id            uuid NULL REFERENCES commerce.order_item(id),
  amount_eur_cents         bigint NULL CHECK (amount_eur_cents IS NULL OR amount_eur_cents > 0),
  status                   text NOT NULL DEFAULT 'PENDING_APPROVAL' CHECK (status IN ('PENDING_APPROVAL','APPROVED')),
  approved_by_admin_id     uuid NULL REFERENCES ops.admin_user(id),
  approver_role            text NULL CHECK (approver_role IS NULL OR approver_role IN ('SUPER_ADMIN','OPS_MANAGER','FINANCE_ANALYST')),
  step_up_challenge_sha256 char(64) NULL UNIQUE CHECK (step_up_challenge_sha256 IS NULL OR step_up_challenge_sha256 ~ '^[0-9a-f]{64}$'),
  approved_by_operator     text NULL CHECK (approved_by_operator IS NULL OR approved_by_operator ~ '^[a-z0-9][a-z0-9._-]{2,63}$'),
  ticket_ref               text NULL CHECK (ticket_ref IS NULL OR ticket_ref ~ '^OPS-[0-9]{1,8}$'),
  approved_at              timestamptz NULL,
  created_at               timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_rar_group CHECK (
       (category IN ('SCENARIO_A_BUYER','SCENARIO_A_AUTO_14D') AND order_item_id IS NOT NULL AND group_key = 'item:' || order_item_id::text)
    OR (category = 'PAYMENT_INTEGRITY' AND order_item_id IS NULL AND group_key LIKE 'pi:%')
    OR (category = 'OPS_MANUAL' AND group_key = 'ops:' || id::text)),
  CONSTRAINT chk_rar_amount CHECK (category = 'PAYMENT_INTEGRITY' OR amount_eur_cents IS NOT NULL),
  CONSTRAINT chk_rar_decision CHECK (
       (status = 'PENDING_APPROVAL' AND approved_at IS NULL AND approved_by_admin_id IS NULL AND approver_role IS NULL
        AND step_up_challenge_sha256 IS NULL AND approved_by_operator IS NULL AND ticket_ref IS NULL)
    OR (status = 'APPROVED' AND approved_at IS NOT NULL AND (
          (approved_by_admin_id IS NOT NULL AND approver_role IS NOT NULL AND step_up_challenge_sha256 IS NOT NULL
           AND approved_by_operator IS NULL AND ticket_ref IS NULL)
       OR (approved_by_operator IS NOT NULL AND ticket_ref IS NOT NULL AND approved_by_admin_id IS NULL
           AND approver_role IS NULL AND step_up_challenge_sha256 IS NULL))))
);
CREATE INDEX ix_rar_queue ON commerce.refund_approval_request (created_at) WHERE status = 'PENDING_APPROVAL';

CREATE FUNCTION commerce.guard_refund_approval_request() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, commerce, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'PENDING_APPROVAL' THEN
      RAISE EXCEPTION 'REFUND_APPROVAL_INSERT_PENDING_ONLY' USING ERRCODE = '42501'; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP <> 'UPDATE' THEN RAISE EXCEPTION 'REFUND_APPROVAL_APPEND_ONLY' USING ERRCODE = '42501'; END IF;
  IF OLD.status = 'APPROVED' OR current_user <> 'migrator'
     OR (NEW.id, NEW.group_key, NEW.category, NEW.order_id, NEW.order_item_id, NEW.amount_eur_cents, NEW.created_at)
        IS DISTINCT FROM (OLD.id, OLD.group_key, OLD.category, OLD.order_id, OLD.order_item_id, OLD.amount_eur_cents, OLD.created_at) THEN
    RAISE EXCEPTION 'REFUND_APPROVAL_IMMUTABLE' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_rar_guard BEFORE INSERT OR UPDATE OR DELETE ON commerce.refund_approval_request
  FOR EACH ROW EXECUTE FUNCTION commerce.guard_refund_approval_request();
CREATE TRIGGER trg_rar_no_trunc BEFORE TRUNCATE ON commerce.refund_approval_request
  FOR EACH STATEMENT EXECUTE FUNCTION commerce.guard_refund_approval_request();

-- B-1: row lock for the invoker-rights obligation trigger (app_core has no UPDATE on the request table)
CREATE FUNCTION commerce.lock_refund_request(p_request_id uuid)
  RETURNS TABLE (req_status text, req_category text, req_group_key text, req_amount bigint, req_order_id uuid, req_order_item_id uuid)
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, commerce, pg_temp AS $$
  SELECT r.status, r.category, r.group_key, r.amount_eur_cents, r.order_id, r.order_item_id
    FROM commerce.refund_approval_request r WHERE r.id = p_request_id FOR UPDATE OF r $$;

ALTER TABLE commerce.settlement_obligation
  ADD COLUMN refund_approval_request_id uuid NULL REFERENCES commerce.refund_approval_request(id),
  ADD COLUMN released_at timestamptz NULL;
ALTER TABLE commerce.settlement_obligation DROP CONSTRAINT settlement_obligation_status_check;
ALTER TABLE commerce.settlement_obligation ADD CONSTRAINT settlement_obligation_status_check CHECK (status = ANY (ARRAY[
  'AWAITING_APPROVAL'::text, 'PENDING'::text, 'VENDOR_PENDING'::text, 'SUCCEEDED'::text, 'MANUAL_PAYOUT_REQUIRED'::text]));
-- validated (not NOT VALID): a dev DB holding pre-T6 refund rows fails loudly and is reset (H-7; README runbook)
ALTER TABLE commerce.settlement_obligation ADD CONSTRAINT chk_so_refund_needs_approval CHECK (
  (kind IN ('FULL_REFUND','PARTIAL_REFUND')) = (refund_approval_request_id IS NOT NULL));
ALTER TABLE commerce.settlement_obligation ADD CONSTRAINT chk_so_release_shape CHECK (
      (status <> 'AWAITING_APPROVAL' OR (refund_approval_request_id IS NOT NULL AND released_at IS NULL))
  AND (refund_approval_request_id IS NULL OR status = 'AWAITING_APPROVAL' OR released_at IS NOT NULL));
CREATE INDEX ix_so_refund_approval ON commerce.settlement_obligation (refund_approval_request_id)
  WHERE refund_approval_request_id IS NOT NULL;

CREATE FUNCTION commerce.guard_refund_obligation() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, commerce, pg_temp AS $$
DECLARE v_req record; v_sum bigint; v_order_pi text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.kind NOT IN ('FULL_REFUND','PARTIAL_REFUND') THEN RETURN NEW; END IF;
    IF NEW.refund_approval_request_id IS NULL THEN
      RAISE EXCEPTION 'REFUND_REQUIRES_PENDING_APPROVAL' USING ERRCODE = '42501'; END IF;
    SELECT * INTO v_req FROM commerce.lock_refund_request(NEW.refund_approval_request_id);
    IF NOT FOUND THEN RAISE EXCEPTION 'REFUND_REQUIRES_PENDING_APPROVAL' USING ERRCODE = '42501'; END IF;
    -- B-6: a replay of an existing obligation is left to the UNIQUE(dedupe_key) arbiter (ON CONFLICT DO NOTHING, else 23505)
    IF EXISTS (SELECT 1 FROM commerce.settlement_obligation s WHERE s.dedupe_key = NEW.dedupe_key) THEN RETURN NEW; END IF;
    IF v_req.req_status <> 'PENDING_APPROVAL' OR NEW.status <> 'AWAITING_APPROVAL' OR NEW.released_at IS NOT NULL THEN
      RAISE EXCEPTION 'REFUND_REQUIRES_PENDING_APPROVAL' USING ERRCODE = '42501'; END IF;
    IF v_req.req_category = 'OPS_MANUAL' THEN
      SELECT o.provider_payment_intent_id INTO v_order_pi FROM commerce."order" o WHERE o.id = v_req.req_order_id;
    END IF;
    IF (v_req.req_category IN ('SCENARIO_A_BUYER','SCENARIO_A_AUTO_14D')
          AND (NEW.kind <> 'PARTIAL_REFUND' OR NEW.order_item_id IS DISTINCT FROM v_req.req_order_item_id))
       OR (v_req.req_category = 'PAYMENT_INTEGRITY'
          AND (NEW.kind <> 'FULL_REFUND' OR NEW.order_id IS DISTINCT FROM v_req.req_order_id
               OR v_req.req_group_key IS DISTINCT FROM ('pi:' || NEW.payment_intent_id)))
       OR (v_req.req_category = 'OPS_MANUAL'
          AND (NEW.kind <> 'PARTIAL_REFUND' OR NEW.order_id IS DISTINCT FROM v_req.req_order_id
               OR v_order_pi IS NULL OR NEW.payment_intent_id IS DISTINCT FROM v_order_pi)) THEN
      RAISE EXCEPTION 'REFUND_REQUEST_MISMATCH' USING ERRCODE = '23514'; END IF;
    IF NEW.kind = 'PARTIAL_REFUND' THEN
      IF NEW.amount_eur_cents IS NULL THEN RAISE EXCEPTION 'REFUND_PARTIAL_AMOUNT_REQUIRED' USING ERRCODE = '23514'; END IF;
      SELECT coalesce(sum(s.amount_eur_cents), 0) INTO v_sum FROM commerce.settlement_obligation s
       WHERE s.refund_approval_request_id = NEW.refund_approval_request_id;
      IF v_sum + NEW.amount_eur_cents > v_req.req_amount THEN   -- req_amount NOT NULL here (chk_rar_amount)
        RAISE EXCEPTION 'REFUND_EXCEEDS_REQUEST' USING ERRCODE = '23514'; END IF;
    END IF;
    RETURN NEW;
  END IF;
  -- UPDATE
  IF OLD.kind NOT IN ('FULL_REFUND','PARTIAL_REFUND') AND NEW.kind NOT IN ('FULL_REFUND','PARTIAL_REFUND') THEN RETURN NEW; END IF;
  IF (NEW.kind, NEW.dedupe_key, NEW.order_id, NEW.order_item_id, NEW.payment_intent_id, NEW.amount_eur_cents, NEW.refund_approval_request_id)
     IS DISTINCT FROM (OLD.kind, OLD.dedupe_key, OLD.order_id, OLD.order_item_id, OLD.payment_intent_id, OLD.amount_eur_cents, OLD.refund_approval_request_id) THEN
    RAISE EXCEPTION 'REFUND_OBLIGATION_IMMUTABLE' USING ERRCODE = '42501'; END IF;
  IF OLD.status <> 'AWAITING_APPROVAL' THEN
    IF NEW.status = 'AWAITING_APPROVAL' THEN
      RAISE EXCEPTION 'REFUND_CANNOT_RETURN_TO_APPROVAL' USING ERRCODE = '42501'; END IF;
    IF NEW.released_at IS DISTINCT FROM OLD.released_at THEN
      RAISE EXCEPTION 'REFUND_RELEASE_REQUIRES_APPROVAL' USING ERRCODE = '42501'; END IF;
    RETURN NEW;
  END IF;
  -- OLD is AWAITING_APPROVAL: frozen (B-11), except the release to PENDING by an approval function
  IF (pg_catalog.to_jsonb(NEW) - ARRAY['status','released_at','updated_at'])
     IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - ARRAY['status','released_at','updated_at']) THEN
    RAISE EXCEPTION 'REFUND_AWAITING_FROZEN' USING ERRCODE = '42501'; END IF;
  IF NEW.status = 'AWAITING_APPROVAL' THEN
    IF NEW.released_at IS NOT NULL THEN RAISE EXCEPTION 'REFUND_RELEASE_REQUIRES_APPROVAL' USING ERRCODE = '42501'; END IF;
    RETURN NEW;
  END IF;
  IF current_user <> 'migrator' THEN
    RAISE EXCEPTION 'REFUND_RELEASE_REQUIRES_APPROVAL' USING ERRCODE = '42501'; END IF;
  IF NEW.status <> 'PENDING' OR NEW.released_at IS NULL
     OR NOT EXISTS (SELECT 1 FROM commerce.refund_approval_request r
                     WHERE r.id = OLD.refund_approval_request_id AND r.status = 'APPROVED') THEN
    RAISE EXCEPTION 'REFUND_RELEASE_REQUIRES_APPROVAL' USING ERRCODE = '42501'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_so_refund_guard BEFORE INSERT OR UPDATE ON commerce.settlement_obligation
  FOR EACH ROW EXECUTE FUNCTION commerce.guard_refund_obligation();

-- the ONLY admin release path (WebAuthn step-up consumed in THIS transaction, bound to the request)
CREATE FUNCTION commerce.approve_refund_request(p_request_id uuid, p_admin_user_id uuid, p_step_up_challenge_sha256 char(64))
  RETURNS TABLE (obligation_id uuid, newly_approved boolean)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, commerce, ops, pg_temp AS $$
DECLARE v_req commerce.refund_approval_request%ROWTYPE; v_admin ops.admin_user%ROWTYPE; v_payload_sha text;
BEGIN
  SELECT * INTO v_req FROM commerce.refund_approval_request WHERE id = p_request_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'REFUND_REQUEST_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  IF v_req.status = 'APPROVED' THEN
    RETURN QUERY SELECT s.id, false FROM commerce.settlement_obligation s
                  WHERE s.refund_approval_request_id = p_request_id ORDER BY s.id;
    RETURN;
  END IF;
  SELECT * INTO v_admin FROM ops.admin_user WHERE id = p_admin_user_id;
  IF NOT FOUND OR v_admin.status <> 'ACTIVE' OR v_admin.role NOT IN ('SUPER_ADMIN','OPS_MANAGER','FINANCE_ANALYST') THEN
    RAISE EXCEPTION 'REFUND_APPROVER_ROLE' USING ERRCODE = '42501'; END IF;
  -- B-4: a FULL_REFUND moves whatever Stripe holds on the intent, which the DB cannot bind: SUPER_ADMIN only
  IF v_admin.role <> 'SUPER_ADMIN' AND (v_req.amount_eur_cents IS NULL
       OR v_req.amount_eur_cents > coalesce(v_admin.refund_cap_eur_cents, 0)
       OR EXISTS (SELECT 1 FROM commerce.settlement_obligation s
                   WHERE s.refund_approval_request_id = p_request_id AND s.kind = 'FULL_REFUND')) THEN
    RAISE EXCEPTION 'REFUND_APPROVAL_CAP_EXCEEDED' USING ERRCODE = '42501'; END IF;
  -- JCS of {"amount_eur_cents","group_key","request_id"}: keys sorted, ASCII-only values (JCS == to_json here)
  v_payload_sha := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.format(
      '{"amount_eur_cents":%s,"group_key":%s,"request_id":%s}',
      coalesce(v_req.amount_eur_cents::text, 'null'), pg_catalog.to_json(v_req.group_key)::text,
      pg_catalog.to_json(v_req.id::text)::text), 'UTF8')), 'hex');
  IF NOT EXISTS (SELECT 1 FROM ops.admin_webauthn_challenge c
                  WHERE c.challenge_sha256 = p_step_up_challenge_sha256 AND c.admin_user_id = p_admin_user_id
                    AND c.purpose = 'STEP_UP' AND c.action_type = 'REFUND_APPROVE' AND c.payload_sha256 = v_payload_sha
                    AND c.consumed_at = pg_catalog.now()) THEN
    RAISE EXCEPTION 'REFUND_APPROVAL_STEP_UP_MISSING' USING ERRCODE = '42501'; END IF;
  UPDATE commerce.refund_approval_request SET status = 'APPROVED', approved_at = now(), approved_by_admin_id = p_admin_user_id,
         approver_role = v_admin.role, step_up_challenge_sha256 = p_step_up_challenge_sha256 WHERE id = p_request_id;
  RETURN QUERY WITH u AS (
    UPDATE commerce.settlement_obligation s SET status = 'PENDING', released_at = now(), updated_at = now()
     WHERE s.refund_approval_request_id = p_request_id AND s.status = 'AWAITING_APPROVAL' RETURNING s.id)
    SELECT u.id, true FROM u ORDER BY u.id;
END $$;

-- INTERIM (M-A3 -> M-C2 only; dropped by 2026120800020): ops CLI approval, ops_admin, ticket-referenced
CREATE FUNCTION commerce.approve_refund_request_cli(p_request_id uuid, p_operator text, p_ticket_ref text)
  RETURNS TABLE (obligation_id uuid, newly_approved boolean)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, commerce, pg_temp AS $$
DECLARE v_req commerce.refund_approval_request%ROWTYPE;
BEGIN
  IF p_operator IS NULL OR p_operator !~ '^[a-z0-9][a-z0-9._-]{2,63}$' OR p_ticket_ref IS NULL OR p_ticket_ref !~ '^OPS-[0-9]{1,8}$' THEN
    RAISE EXCEPTION 'REFUND_CLI_ARGS_INVALID' USING ERRCODE = '22023'; END IF;
  SELECT * INTO v_req FROM commerce.refund_approval_request WHERE id = p_request_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'REFUND_REQUEST_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  IF v_req.status = 'APPROVED' THEN
    RETURN QUERY SELECT s.id, false FROM commerce.settlement_obligation s
                  WHERE s.refund_approval_request_id = p_request_id ORDER BY s.id;
    RETURN;
  END IF;
  UPDATE commerce.refund_approval_request SET status = 'APPROVED', approved_at = now(),
         approved_by_operator = p_operator, ticket_ref = p_ticket_ref WHERE id = p_request_id;
  RETURN QUERY WITH u AS (
    UPDATE commerce.settlement_obligation s SET status = 'PENDING', released_at = now(), updated_at = now()
     WHERE s.refund_approval_request_id = p_request_id AND s.status = 'AWAITING_APPROVAL' RETURNING s.id)
    SELECT u.id, true FROM u ORDER BY u.id;
END $$;

-- B. Corrected documents after submission (FO-T6-2) ---------------------------------------------------------------
CREATE TABLE apps.document_correction_request (
  id                      uuid PRIMARY KEY,
  checklist_item_id       uuid NOT NULL REFERENCES apps.checklist_item(id) ON DELETE CASCADE,
  source                  text NOT NULL CHECK (source IN ('STUDENT','STAFF')),
  flag_code               text NOT NULL CHECK (flag_code IN ('ILLEGIBLE','EXPIRED','WRONG_DOCUMENT','TRANSLATION_REQUIRED',
                                                           'CERTIFICATION_REQUIRED','OTHER')),
  status                  text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','VERIFIED','DECLINED','EXPIRED','CLOSED')),
  opened_by_admin_id      uuid NULL REFERENCES ops.admin_user(id),
  replacement_document_id uuid NULL REFERENCES vault.document(id) ON DELETE SET NULL,
  created_at              timestamptz NOT NULL DEFAULT now(),
  expires_at              timestamptz NOT NULL DEFAULT (now() + INTERVAL '30 days'),
  resolved_at             timestamptz NULL,
  CONSTRAINT chk_dcr_source CHECK ((source = 'STAFF') = (opened_by_admin_id IS NOT NULL)),
  CONSTRAINT chk_dcr_ttl CHECK (expires_at > created_at AND expires_at <= created_at + INTERVAL '30 days'),
  CONSTRAINT chk_dcr_resolved CHECK ((status = 'OPEN') = (resolved_at IS NULL))
);
CREATE UNIQUE INDEX uq_dcr_open_item ON apps.document_correction_request (checklist_item_id) WHERE status = 'OPEN';
CREATE INDEX ix_dcr_replacement ON apps.document_correction_request (replacement_document_id) WHERE replacement_document_id IS NOT NULL;

-- B-8: an application leaving SUBMITTED closes its open corrections in the same transaction
CREATE FUNCTION apps.close_corrections_on_application_exit() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, apps, pg_temp AS $$
BEGIN
  UPDATE apps.document_correction_request r SET status = 'CLOSED', resolved_at = now()
    FROM apps.checklist_item ci
   WHERE ci.id = r.checklist_item_id AND ci.application_id = NEW.id AND r.status = 'OPEN';
  RETURN NULL;
END $$;
CREATE TRIGGER trg_application_close_corrections AFTER UPDATE OF status ON apps.application
  FOR EACH ROW WHEN (OLD.status = 'SUBMITTED' AND NEW.status IS DISTINCT FROM 'SUBMITTED')
  EXECUTE FUNCTION apps.close_corrections_on_application_exit();

-- C. Grants ----------------------------------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION commerce.guard_refund_approval_request(), commerce.guard_refund_obligation(),
  commerce.lock_refund_request(uuid), commerce.approve_refund_request(uuid,uuid,char),
  commerce.approve_refund_request_cli(uuid,text,text), apps.close_corrections_on_application_exit() FROM PUBLIC;
GRANT SELECT ON commerce.refund_approval_request TO app_core;
GRANT INSERT (id, group_key, category, order_id, order_item_id, amount_eur_cents) ON commerce.refund_approval_request TO app_core;
GRANT EXECUTE ON FUNCTION commerce.lock_refund_request(uuid) TO app_core;
GRANT EXECUTE ON FUNCTION commerce.approve_refund_request(uuid,uuid,char) TO ops_api;
GRANT EXECUTE ON FUNCTION commerce.approve_refund_request_cli(uuid,text,text) TO ops_admin;
GRANT SELECT ON apps.document_correction_request TO app_core;
GRANT INSERT (id, checklist_item_id, source, flag_code, opened_by_admin_id) ON apps.document_correction_request TO app_core;
GRANT UPDATE (status, replacement_document_id, resolved_at) ON apps.document_correction_request TO app_core;

-- D. T6 M-A3 carries (rulings after TC-21) --------------------------------------------------------------------------
-- MA2-C1 F4: crash-safe Telegram update dedupe (lease claim; completed_at is set after a successful dispatch)
-- undeliverable_class: why a completed update was undeliverable (read by the M-A3b spike sweep; no ticket logic here)
ALTER TABLE msg.telegram_update_dedupe ADD COLUMN completed_at timestamptz NULL,
  ADD COLUMN undeliverable_class text NULL CHECK (undeliverable_class IN ('FORBIDDEN','BAD_REQUEST'));
GRANT UPDATE (received_at, completed_at, undeliverable_class) ON msg.telegram_update_dedupe TO app_core;

-- MA1-C2: partial indexes for the receipt watch and the lost-response (503) predicate
CREATE INDEX ix_dgroup_receipt_pending ON msg.delivery_group (created_at) WHERE kind = 'RECEIPT' AND status = 'PENDING';
CREATE INDEX ix_outbox_inflight ON msg.outbox (recipient_hmac) WHERE provider_message_id IS NULL AND status IN ('SENDING','QUEUED');

-- MA1-C1 C-4: the receipt source fields are what the VOS 55 receipt renders. order_ref and gross_eur_cents are immutable from
-- INSERT; the snapshot is written exactly once, NULL -> value, and only in the paid-commit transaction (paid_at set)
CREATE FUNCTION commerce.guard_order_receipt_source() RETURNS trigger LANGUAGE plpgsql
  SET search_path = pg_catalog, commerce, pg_temp AS $$
BEGIN
  IF NEW.order_ref IS DISTINCT FROM OLD.order_ref OR NEW.gross_eur_cents IS DISTINCT FROM OLD.gross_eur_cents THEN
    RAISE EXCEPTION 'ORDER_RECEIPT_SOURCE_IMMUTABLE' USING ERRCODE = '42501'; END IF;
  IF NEW.receipt_snapshot_json IS DISTINCT FROM OLD.receipt_snapshot_json
     AND (OLD.receipt_snapshot_json IS NOT NULL OR NEW.paid_at IS NULL) THEN
    RAISE EXCEPTION 'ORDER_RECEIPT_SOURCE_IMMUTABLE' USING ERRCODE = '42501'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_order_receipt_source BEFORE UPDATE OF order_ref, gross_eur_cents, receipt_snapshot_json
  ON commerce."order" FOR EACH ROW EXECUTE FUNCTION commerce.guard_order_receipt_source();
REVOKE ALL ON FUNCTION commerce.guard_order_receipt_source() FROM PUBLIC;
RESET ROLE;

-- migrate:down
-- No preflight here (TC-18 §5): scripts/db-rollback-preflights.mjs['2026120800018'] refuses first (TC-20 §1.P).
SET LOCAL ROLE migrator;
DROP TRIGGER trg_order_receipt_source ON commerce."order";
DROP FUNCTION commerce.guard_order_receipt_source();
DROP INDEX msg.ix_outbox_inflight;
DROP INDEX msg.ix_dgroup_receipt_pending;
REVOKE UPDATE (received_at, completed_at, undeliverable_class) ON msg.telegram_update_dedupe FROM app_core;
ALTER TABLE msg.telegram_update_dedupe DROP COLUMN undeliverable_class, DROP COLUMN completed_at;
DROP TRIGGER trg_application_close_corrections ON apps.application;
DROP FUNCTION apps.close_corrections_on_application_exit();
DROP TABLE apps.document_correction_request;
DROP TRIGGER trg_so_refund_guard ON commerce.settlement_obligation;
DROP FUNCTION commerce.guard_refund_obligation();
DROP FUNCTION commerce.approve_refund_request(uuid,uuid,char);
DROP FUNCTION commerce.approve_refund_request_cli(uuid,text,text);
DROP FUNCTION commerce.lock_refund_request(uuid);
DROP INDEX commerce.ix_so_refund_approval;
ALTER TABLE commerce.settlement_obligation DROP CONSTRAINT chk_so_release_shape, DROP CONSTRAINT chk_so_refund_needs_approval,
  DROP CONSTRAINT settlement_obligation_status_check;
ALTER TABLE commerce.settlement_obligation ADD CONSTRAINT settlement_obligation_status_check CHECK ((status = ANY (ARRAY[
  'PENDING'::text, 'VENDOR_PENDING'::text, 'SUCCEEDED'::text, 'MANUAL_PAYOUT_REQUIRED'::text])));
ALTER TABLE commerce.settlement_obligation DROP COLUMN released_at, DROP COLUMN refund_approval_request_id;
DROP TABLE commerce.refund_approval_request;
DROP FUNCTION commerce.guard_refund_approval_request();
RESET ROLE;
