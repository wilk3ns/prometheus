-- migrate:up
-- T8 P2 (ENG-T8 ADR-S-T8-12, A1 H-2 / H-8 / M-1 / M-2 / M-3): the ops-api stops inheriting app_core. 0001-0033 are FROZEN.
--   1  roles: `ALTER ROLE ops_api NOINHERIT`, `REVOKE app_core` from the ops-api login, and the post-condition asserted (not the statement): the login holds no route to app_core.
--      This block runs as the dbmate admin (a role membership cannot be revoked as the migrator); everything below runs as the migrator.
--   2  the ops-api's own rights (the matrix of the plan is the CEILING). Method: revoke, run the ops integration tests as the real `ops_api_server` login, add a grant only for a 42501
--      whose statement is named in the comment next to it. A 42501 on a commerce, identity or vault lock is NEVER fixed with a grant: those locks are the `commerce.api_lock_*` definers below.
--   3  five lock/stamp/release definers + the e-mail HMAC lookup (A ruling: the HMAC column is never granted) (every one pins its search_path, takes no PUBLIC execute and is granted by name to ops_api ONLY; app_core has none, asserted by db:verify):
--        api_lock_applicant / api_lock_order                         L1 / L2 row locks (L6 is locked inside api_unlock_dispute_swap) behind SQL, refused unless L0 is held (L0_NOT_HELD, as ops_lock_applicant_for_obligation)
--        api_unlock_dispute_swap                                     role-checked stamp of `swap_unlocked_at` over the lineage of an application, locks L2 -> L6, no step-up (the route has none)
--        api_release_held_credit                                     a sibling-held head becomes AVAILABLE, step-up consumed in this transaction + the override row of this order
--        api_release_credits_after_settle                            the reserved credits of a FAILED order come back after an operator SETTLED its FULL_REFUND in this transaction
--   4  trg_so_ops_insert_guard: an ops-api session may insert only the obligation rows its flows write (the allowlist is in the function, each row names its flow)
--   5  ops.deployment_marker (A1 H-2): "a rehearsal ever ran in this database", set only by the migrate one-shot, never back to false, never deleted

-- 1. ------------------------------------------------------------------------------------------------------------------------------
ALTER ROLE ops_api NOINHERIT;
DO $roles$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'ops_api_server') THEN
    -- the revoked grantees are logged (reviewer P2 M-6): the membership is CLUSTER-wide, a migration run on a shared Postgres changes every database on it
    RAISE NOTICE '0034: revoking app_core from ops_api_server (membership held before: %)', pg_catalog.pg_has_role('ops_api_server', 'app_core', 'MEMBER');
    REVOKE app_core FROM ops_api_server;
  END IF;
  RAISE NOTICE '0034: revoking app_core from ops_api (membership held before: %)', pg_catalog.pg_has_role('ops_api', 'app_core', 'MEMBER');
  REVOKE app_core FROM ops_api;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'ops_api_server')
     AND pg_catalog.pg_has_role('ops_api_server', 'app_core', 'MEMBER') THEN
    RAISE EXCEPTION 'OPS_API_STILL_INHERITS: ops_api_server still holds app_core (a grant by another grantor?)' USING ERRCODE = '55000';
  END IF;
  IF pg_catalog.pg_has_role('ops_api', 'app_core', 'MEMBER') THEN
    RAISE EXCEPTION 'OPS_API_STILL_INHERITS: ops_api still holds app_core' USING ERRCODE = '55000';
  END IF;
END $roles$;

SET LOCAL ROLE migrator;

-- 2. ------------------------------------------------------------------------------------------------------------------------------
GRANT USAGE ON SCHEMA apps, commerce, compliance, identity, msg, vault, wiki TO ops_api;

-- identity: the applicant by column. Never the e-mail / identity-anchor HMACs, the OIDC subjects or the Telegram link token hash.
GRANT SELECT (id, full_name_latin, personal_email, email_verified_at, phone_e164, dob, citizenship_country, residence_country, profile_completed_at,
              minor_notice_ack_at, minor_notice_copy_sha256, preferred_channel, preferred_language, status, telegram_chat_id, telegram_link_expires_at,
              attribution_json, profile_version, last_login_at, created_at, deletion_requested_at, first_deletion_requested_at, telegram_linked_at,
              analytics_opt_out)
  ON identity.applicant TO ops_api;

-- apps
GRANT SELECT ON apps.application, apps.checklist_item, apps.slot_group, apps.due_timer, apps.document_correction_request, apps.wiki_curator_request TO ops_api;
GRANT INSERT ON apps.due_timer, apps.wiki_curator_request TO ops_api;
-- UPDATE by column, each one named by the statement that needed it (42501 found by running the ops integration tests as ops_api_server). `FOR UPDATE` itself needs one UPDATE column:
--   application   `select ... from apps.application where id = $1 for update` (lockApplicationForPackIn, the first lock of every application action) and the writes of those actions:
--                 status, updated_at                                        syncReadinessIn, setApplicationStatusIn, markApplicationIneligibleIn   (waive, close-ineligible, mark-submitted)
--                 eligibility_verdict                                       markApplicationIneligibleIn: `set status = 'CANCELLED_INELIGIBLE', eligibility_verdict = 'INELIGIBLE'`
--                 swap_locked_at, submitted_at, external_application_ref,
--                 receipt_document_id, next_portal_reminder_at              markSubmittedIn (Stage 6 submission recorded by an operator)
--                 blueprint_attempt, resolve_requested_at                   reResolveIn (`set status, blueprint_attempt = $n, resolve_requested_at = now()`)
--   checklist_item `update apps.checklist_item set status, waiver_reason, waived_by_admin_id, waived_at, updated_at` (waiveItem) and `set status, linked_document_id, updated_at` (the document override's readiness link)
--   document_correction_request `update ... set status = 'VERIFIED', replacement_document_id, resolved_at = now()` (verifyCorrectionsIn: the document override verifies an open correction request)
--   due_timer     `UPDATE apps.due_timer SET fired_at = now() WHERE dedupe_key = 'drive:<obligation>'` (settleEffectsIn), `set cancelled_at` (cancelTimersIn) and `set run_at` (nudgeIn / armIn)
GRANT UPDATE (status, updated_at, eligibility_verdict, swap_locked_at, submitted_at, external_application_ref, receipt_document_id, next_portal_reminder_at,
              blueprint_attempt, resolve_requested_at) ON apps.application TO ops_api;
GRANT UPDATE (status, linked_document_id, updated_at, waiver_reason, waived_by_admin_id, waived_at) ON apps.checklist_item TO ops_api;
GRANT UPDATE (status, replacement_document_id, resolved_at) ON apps.document_correction_request TO ops_api;
-- slot_group (ruling P2-2): `select strictest_constraints_json from apps.slot_group where id = $1 and applicant_id = $2 for update` (linkDocumentIn, the document override) needs one UPDATE column.
-- It is the only one: the lock is the point, `updated_at` is read by nothing under apps/. A raw UPDATE of strictest_constraints_json stays a 42501.
GRANT UPDATE (updated_at) ON apps.slot_group TO ops_api;
-- compiled_blueprint (ruling P2-A): the document override runs applyTranslationWaiverIn, which joins it (translation-waiver.ts) to read the programme requirements
GRANT SELECT (id, payload_json) ON apps.compiled_blueprint TO ops_api;
GRANT UPDATE (run_at, fired_at, cancelled_at) ON apps.due_timer TO ops_api;

-- commerce: the order without the payer's and the guardian's address, the pay link without its token hash
GRANT SELECT (id, order_ref, applicant_id, quote_id, season_code, catalog_used, promo_code, priced_inputs_json, priced_sha256, status, paid_by_role, currency,
              tax_jurisdiction, az_vat_regime, list_subtotal_eur_cents, tier1_discount_eur_cents, promo_discount_eur_cents, swap_credit_used_eur_cents,
              promo_credit_used_eur_cents, gross_eur_cents, vat_eur_cents, net_eur_cents, provider_payment_intent_id, requires_guardian,
              payment_window_expires_at, close_reason, processing_rearm_count, paid_at, vos_55_email_delivered_at, created_at, card_bin_country,
              receipt_snapshot_json, closed_at, order_kind, swap_from_order_item_id, swap_target_application_id, vat_credit_note_eur_cents, price_set_id,
              campaign_id, campaign_pct)
  ON commerce."order" TO ops_api;
GRANT SELECT (id, order_id, status, expires_at, consumed_at, created_at) ON commerce.parent_pay_link TO ops_api;
GRANT SELECT ON commerce.order_item, commerce.credit_head, commerce.credit_ledger, commerce.settlement_obligation, commerce.refund_approval_request,
                commerce.settlement_resolution_audit, commerce.promo_code, commerce.cac_payout, commerce.price_set,
                commerce.price_campaign TO ops_api;
-- fraud_identity_signal by column (ruling P2-B): the sibling hold reads card and passport only (sibling-hold.ts); the e-mail and phone HMACs stay out
GRANT SELECT (applicant_id, card_fingerprint_hmac, icao_mrz_hmac) ON commerce.fraud_identity_signal TO ops_api;
-- INSERT only, by column (ObligationWriter): no UPDATE, no DELETE. The kinds an ops-api session may insert are fenced by trg_so_ops_insert_guard.
GRANT INSERT (id, dedupe_key, kind, order_id, order_item_id, payment_intent_id, amount_eur_cents, reason_code, status, refund_approval_request_id)
  ON commerce.settlement_obligation TO ops_api;
GRANT INSERT (id, group_key, category, order_id, order_item_id, amount_eur_cents, created_by_admin_id) ON commerce.refund_approval_request TO ops_api;

-- compliance
GRANT SELECT ON compliance.checkout_attestation_log, compliance.chain_head TO ops_api;
GRANT INSERT ON compliance.checkout_attestation_log TO ops_api;

-- vault: the document without its extracted text and the MRZ HMAC; the three facts views
GRANT SELECT (id, applicant_id, slot_group_id, document_type, quarantine_blob, clean_blob, preview_blob, sha256, out_sha256, preview_sha256, size_bytes, mime,
              pades_present, validation_status, report_json, expires_on, purge_after, created_at, updated_at, sandbox_failures, effects_done_at)
  ON vault.document TO ops_api;
GRANT SELECT ON vault.document_issue_facts_v, vault.document_checklist_facts_v, vault.prior_degree_facts_v TO ops_api;

-- msg
GRANT SELECT, INSERT ON msg.conversation_thread, msg.conversation_message TO ops_api;
GRANT INSERT ON msg.outbox TO ops_api;
-- `SELECT human_takeover_active FROM msg.conversation_thread WHERE applicant_id = $1 FOR UPDATE` (KyselyThreadTakeover, KyselyHumanMessages) needs an UPDATE column; the writes are
-- `UPDATE msg.conversation_thread SET human_takeover_active, takeover_admin_id, takeover_started_at, takeover_reason_code` (takeover) and `SET last_message_at = now()` (a staff reply)
GRANT UPDATE (human_takeover_active, takeover_admin_id, takeover_started_at, takeover_reason_code, last_message_at) ON msg.conversation_thread TO ops_api;

-- ops, econ, wiki
GRANT SELECT ON ops.discrepancy_ticket, ops.system_feature_flag TO ops_api;
GRANT SELECT ON econ.breaker_state, econ.breaker_event, econ.ai_usage_ledger, econ.rate_card TO ops_api;
GRANT SELECT ON wiki.program TO ops_api;

-- the guard trigger of an obligation insert (`commerce.guard_refund_obligation`, SECURITY INVOKER) runs `SELECT * FROM commerce.lock_refund_request(NEW.refund_approval_request_id)` as the inserting login:
-- the manual-refund leg insert (ObligationWriter.enqueueIn, PARTIAL_REFUND) is a 42501 without it (ruling P2-4, confirmed; A1 M-3 names it). New ability, accepted: the login can hold a refund request
-- locked, without L0, until its transaction ends, which delays an approval. It cannot change the row (no UPDATE grant).
GRANT EXECUTE ON FUNCTION commerce.lock_refund_request(uuid) TO ops_api;
GRANT EXECUTE ON FUNCTION ops.raise_ticket(uuid, text, text, text, uuid, uuid, text, timestamptz, jsonb, boolean), ops.ticket_auto_resolve(text, text) TO ops_api;

-- 3. ------------------------------------------------------------------------------------------------------------------------------
-- L0 is the first lock of every commerce transaction: a definer that takes a commerce row lock refuses to run without it (the check of ops_lock_applicant_for_obligation, written once)
CREATE FUNCTION commerce.assert_l0_held() RETURNS void
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_locks
                  WHERE locktype = 'advisory' AND pid = pg_catalog.pg_backend_pid()
                    AND classid = 7401 AND objid = 1 AND objsubid = 2 AND granted) THEN
    RAISE EXCEPTION 'L0_NOT_HELD' USING ERRCODE = '55000';
  END IF;
END $$;

CREATE FUNCTION commerce.api_lock_applicant(p_id uuid) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM commerce.assert_l0_held();
  PERFORM 1 FROM identity.applicant a WHERE a.id = p_id FOR NO KEY UPDATE;
  RETURN FOUND;
END $$;

CREATE FUNCTION commerce.api_lock_order(p_id uuid) RETURNS text
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_status text;
BEGIN
  PERFORM commerce.assert_l0_held();
  SELECT o.status INTO v_status FROM commerce."order" o WHERE o.id = p_id FOR UPDATE;
  RETURN v_status;
END $$;

-- ENG-T5 section 0 rule 4 / TECH_CONSULT-9 H3: a dispute that was `won` AFTER a chargeback was activated keeps the lineage swap-locked until an operator unlocks it. The lineage is the application's
-- item order plus every order of its payment legs (domain/swap-legs.ts parseLegs: fail-closed, one malformed leg makes the whole value unusable = nothing to unlock). `chargeback_activated_at` is never touched.
-- Returns the number of disputes unlocked (0 = nothing to unlock). Raises DISPUTE_STILL_OPEN when another dispute of the lineage keeps it locked (the caller rolls back).
CREATE FUNCTION commerce.api_unlock_dispute_swap(p_admin uuid, p_application uuid) RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_role text;
  v_item_order uuid;
  v_legs jsonb;
  v_leg jsonb;
  v_orders uuid[];
  v_pis text[] := ARRAY[]::text[];
  v_ids uuid[];
  v_cleared integer;
BEGIN
  SELECT u.role INTO v_role FROM ops.admin_user u WHERE u.id = p_admin AND u.status = 'ACTIVE';
  IF v_role IS NULL OR NOT ops.role_may(v_role, 'APPLICATION_OPS_WORK') THEN
    RAISE EXCEPTION 'DISPUTE_UNLOCK_ROLE' USING ERRCODE = '42501'; END IF;
  PERFORM commerce.assert_l0_held();
  SELECT i.order_id, i.source_payment_legs_json INTO v_item_order, v_legs
    FROM apps.application a JOIN commerce.order_item i ON i.id = a.order_item_id WHERE a.id = p_application;
  IF NOT FOUND THEN RAISE EXCEPTION 'APPLICATION_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  IF pg_catalog.jsonb_typeof(v_legs) IS DISTINCT FROM 'array' THEN RETURN 0; END IF;
  v_orders := ARRAY[v_item_order];
  FOR v_leg IN SELECT e FROM pg_catalog.jsonb_array_elements(v_legs) e LOOP
    IF pg_catalog.jsonb_typeof(v_leg) IS DISTINCT FROM 'object'
       OR pg_catalog.jsonb_typeof(v_leg -> 'order_id') IS DISTINCT FROM 'string'
       OR pg_catalog.jsonb_typeof(v_leg -> 'payment_intent_id') NOT IN ('string', 'null')
       OR pg_catalog.jsonb_typeof(v_leg -> 'card_cents') IS DISTINCT FROM 'number' THEN
      RETURN 0;
    END IF;
    -- parity with parseLegs (reviewer P2 M-7): card_cents is a non-negative SAFE integer (Number.isSafeInteger)
    IF (v_leg ->> 'card_cents')::numeric < 0 OR (v_leg ->> 'card_cents')::numeric <> pg_catalog.trunc((v_leg ->> 'card_cents')::numeric)
       OR (v_leg ->> 'card_cents')::numeric > 9007199254740991 THEN
      RETURN 0;
    END IF;
    v_orders := v_orders || (v_leg ->> 'order_id')::uuid;
    IF v_leg ->> 'payment_intent_id' IS NOT NULL THEN v_pis := v_pis || (v_leg ->> 'payment_intent_id'); END IF;
  END LOOP;
  SELECT pg_catalog.array_agg(DISTINCT x ORDER BY x) INTO v_orders FROM pg_catalog.unnest(v_orders) x;
  -- L2 (re-entrant: the caller's lock set holds them already), ascending; then L6, ascending
  PERFORM 1 FROM commerce."order" o WHERE o.id = ANY (v_orders) ORDER BY o.id FOR UPDATE;
  SELECT pg_catalog.array_agg(c.id ORDER BY c.id) INTO v_ids FROM (
    SELECT s.id FROM commerce.settlement_obligation s
     WHERE s.kind = 'DISPUTE' AND s.dispute_status = 'won' AND s.chargeback_activated_at IS NOT NULL AND s.swap_unlocked_at IS NULL
       AND (s.order_id = ANY (v_orders) OR s.payment_intent_id = ANY (v_pis))
     ORDER BY s.id FOR UPDATE) c;
  IF v_ids IS NULL THEN RETURN 0; END IF;
  UPDATE commerce.settlement_obligation SET swap_unlocked_at = pg_catalog.now() WHERE id = ANY (v_ids);
  GET DIAGNOSTICS v_cleared = ROW_COUNT;
  -- the ONE definition of "disputed" (domain: lineageDisputedIn): any other dispute of the lineage still locks it
  IF EXISTS (SELECT 1 FROM commerce."order" o WHERE o.id = ANY (v_orders) AND o.status = 'DISPUTED')
     OR EXISTS (SELECT 1 FROM commerce.settlement_obligation s
                 WHERE s.kind = 'DISPUTE' AND (s.order_id = ANY (v_orders) OR s.payment_intent_id = ANY (v_pis))
                   AND (s.dispute_status IS NULL
                        OR s.dispute_status IN ('needs_response', 'under_review', 'warning_needs_response', 'warning_under_review', 'lost')
                        OR (s.dispute_status = 'won' AND s.chargeback_activated_at IS NOT NULL AND s.swap_unlocked_at IS NULL))) THEN
    RAISE EXCEPTION 'DISPUTE_STILL_OPEN' USING ERRCODE = '55000'; END IF;
  RETURN v_cleared;
END $$;

-- ENG-T6 section 6 M2/M6: a referral reward held because buyer and referrer share a card is released by an Ops decision. The override row (card, season, passport) was written by this transaction under the
-- SIBLING_CARD_OVERRIDE step-up; the head must still be held. The ledger transition itself is the existing commerce.credit_transition (append-only ledger, its state machine unchanged).
CREATE FUNCTION commerce.api_release_held_credit(p_admin uuid, p_challenge_sha char(64), p_head uuid, p_new uuid) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_order uuid;
BEGIN
  PERFORM commerce.assert_l0_held();   -- first (reviewer P2 M-8): the L0 refusal is reachable without a consumed step-up
  PERFORM ops.assert_step_up_in_tx(p_admin, p_challenge_sha, 'SIBLING_CARD_OVERRIDE');
  SELECT h.order_id INTO v_order FROM commerce.credit_head h WHERE h.id = p_head AND h.status = 'HELD_SIBLING_REVIEW';
  IF NOT FOUND THEN RAISE EXCEPTION 'CREDIT_NOT_HELD' USING ERRCODE = '55000'; END IF;
  IF NOT EXISTS (SELECT 1 FROM ops.sibling_card_override o
                  WHERE o.order_id = v_order AND o.admin_user_id = p_admin AND o.step_up_challenge_sha256 = p_challenge_sha AND o.created_at = pg_catalog.now()) THEN
    RAISE EXCEPTION 'SIBLING_OVERRIDE_NOT_RECORDED' USING ERRCODE = '42501'; END IF;
  PERFORM commerce.credit_transition(p_head, p_new, 'AVAILABLE', 'OPS_CORRECTION', 'SIBLING_OVERRIDE: released by an Ops decision');
END $$;

-- ENG-T4 section 4.4 R-3: the credits a FAILED order reserved come back once the customer is repaid. The operator's SETTLE of the order's FULL_REFUND (api_resolve_obligation, step-up inside) happened in this
-- transaction: the obligation is SUCCEEDED with an operator resolution and was updated now. The release itself is the existing commerce.credit_release_after_refund (which re-checks FAILED + SUCCEEDED).
CREATE FUNCTION commerce.api_release_credits_after_settle(p_obligation uuid) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_order uuid;
BEGIN
  PERFORM commerce.assert_l0_held();
  SELECT s.order_id INTO v_order FROM commerce.settlement_obligation s
   WHERE s.id = p_obligation AND s.kind = 'FULL_REFUND' AND s.status = 'SUCCEEDED'
     AND s.ops_resolution IS NOT NULL AND s.ops_resolution <> 'CLAIM_IN_PROGRESS' AND s.updated_at = pg_catalog.now();
  IF v_order IS NULL THEN RAISE EXCEPTION 'OBLIGATION_NOT_SETTLED_NOW' USING ERRCODE = '42501'; END IF;
  PERFORM commerce.credit_release_after_refund(v_order);
END $$;

REVOKE ALL ON FUNCTION commerce.assert_l0_held(), commerce.api_lock_applicant(uuid), commerce.api_lock_order(uuid),
  commerce.api_unlock_dispute_swap(uuid, uuid), commerce.api_release_held_credit(uuid, char, uuid, uuid), commerce.api_release_credits_after_settle(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commerce.api_lock_applicant(uuid), commerce.api_lock_order(uuid),
  commerce.api_unlock_dispute_swap(uuid, uuid), commerce.api_release_held_credit(uuid, char, uuid, uuid), commerce.api_release_credits_after_settle(uuid) TO ops_api;

-- ruling P2-1: the directory finds an applicant by the keyed HMAC of an exact e-mail WITHOUT the login holding the column (no match = NULL, nothing raised).
CREATE FUNCTION identity.api_find_applicant_by_email_hmac(p_hmac text) RETURNS uuid
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT a.id FROM identity.applicant a WHERE a.email_canonical_hmac = p_hmac::bpchar $$;
REVOKE ALL ON FUNCTION identity.api_find_applicant_by_email_hmac(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION identity.api_find_applicant_by_email_hmac(text) TO ops_api;

-- 4. ------------------------------------------------------------------------------------------------------------------------------
-- The column INSERT grant stays because three ops flows share ObligationWriter; this trigger keeps it from being a general INSERT. For a session of the ops-api login (the definers it calls run as the
-- migrator, session_user stays the login) only the rows below pass, anything else is 42501 OBLIGATION_KIND_FORBIDDEN. Each row names the flow that needs it (found by running every ops flow as the real login):
--   PARTIAL_REFUND                    POST /admin/orders/:orderId/refund                    (KyselyManualRefund: the staff request's one leg; chk_so_refund_needs_approval still applies)
--   SEND_RECEIPT / FAILED_REFUND      settlement resolve SETTLE of a repaid FAILED order     (KyselySettlementAdmin.enqueueFailedRefundMail) and POST .../mail-resend, template failed-refund (commerce.api_enqueue_mail)
--   SEND_RECEIPT / MANUAL_PAYOUT      POST /admin/settlement-obligations/:id/mail-resend, template manual (commerce.api_enqueue_mail -> ops_enqueue_mail)
CREATE FUNCTION commerce.guard_so_ops_insert() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF pg_catalog.pg_has_role(session_user, 'ops_api', 'MEMBER')
     AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = session_user AND r.rolsuper) THEN   -- a superuser login is the operator's, not the ops-api's
    IF NOT (NEW.kind = 'PARTIAL_REFUND'
            OR (NEW.kind = 'SEND_RECEIPT' AND NEW.reason_code IN ('FAILED_REFUND', 'MANUAL_PAYOUT'))) THEN
      RAISE EXCEPTION 'OBLIGATION_KIND_FORBIDDEN' USING ERRCODE = '42501'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_so_ops_insert_guard BEFORE INSERT ON commerce.settlement_obligation FOR EACH ROW EXECUTE FUNCTION commerce.guard_so_ops_insert();
REVOKE ALL ON FUNCTION commerce.guard_so_ops_insert() FROM PUBLIC;

-- 5. ------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE ops.deployment_marker (
  singleton          boolean     PRIMARY KEY DEFAULT true CHECK (singleton),
  rehearsal_ever     boolean     NOT NULL DEFAULT false,
  first_rehearsal_at timestamptz,
  CHECK (rehearsal_ever = (first_rehearsal_at IS NOT NULL))
);
INSERT INTO ops.deployment_marker (singleton) VALUES (true);

CREATE FUNCTION ops.guard_deployment_marker() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' OR TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'DEPLOYMENT_MARKER_IMMUTABLE' USING ERRCODE = '42501'; END IF;
  IF OLD.rehearsal_ever AND (NOT NEW.rehearsal_ever OR NEW.first_rehearsal_at IS DISTINCT FROM OLD.first_rehearsal_at) THEN
    RAISE EXCEPTION 'DEPLOYMENT_MARKER_NEVER_BACK' USING ERRCODE = '42501'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_deployment_marker_row BEFORE UPDATE OR DELETE ON ops.deployment_marker FOR EACH ROW EXECUTE FUNCTION ops.guard_deployment_marker();
CREATE TRIGGER trg_deployment_marker_truncate BEFORE TRUNCATE ON ops.deployment_marker FOR EACH STATEMENT EXECUTE FUNCTION ops.guard_deployment_marker();
REVOKE ALL ON FUNCTION ops.guard_deployment_marker() FROM PUBLIC;
-- read by the three processes at boot; written only by the migrate one-shot (its own login, not a runtime role)
GRANT SELECT ON ops.deployment_marker TO app_core, ops_api, wiki_writer;

RESET ROLE;

-- migrate:down
SET LOCAL ROLE migrator;

DROP TRIGGER trg_deployment_marker_truncate ON ops.deployment_marker;
DROP TRIGGER trg_deployment_marker_row ON ops.deployment_marker;
DROP FUNCTION ops.guard_deployment_marker();
DROP TABLE ops.deployment_marker;

DROP TRIGGER trg_so_ops_insert_guard ON commerce.settlement_obligation;
DROP FUNCTION commerce.guard_so_ops_insert();

DROP FUNCTION identity.api_find_applicant_by_email_hmac(text);
DROP FUNCTION commerce.api_release_credits_after_settle(uuid), commerce.api_release_held_credit(uuid, char, uuid, uuid), commerce.api_unlock_dispute_swap(uuid, uuid),
  commerce.api_lock_order(uuid), commerce.api_lock_applicant(uuid), commerce.assert_l0_held();

REVOKE EXECUTE ON FUNCTION commerce.lock_refund_request(uuid) FROM ops_api;
REVOKE EXECUTE ON FUNCTION ops.raise_ticket(uuid, text, text, text, uuid, uuid, text, timestamptz, jsonb, boolean), ops.ticket_auto_resolve(text, text) FROM ops_api;
REVOKE SELECT ON wiki.program FROM ops_api;
REVOKE SELECT ON econ.breaker_state, econ.breaker_event, econ.ai_usage_ledger, econ.rate_card FROM ops_api;
REVOKE SELECT ON ops.discrepancy_ticket, ops.system_feature_flag FROM ops_api;
REVOKE SELECT, INSERT, UPDATE ON msg.conversation_thread FROM ops_api;
REVOKE SELECT, INSERT ON msg.conversation_message FROM ops_api;
REVOKE INSERT ON msg.outbox FROM ops_api;
REVOKE SELECT ON vault.document, vault.document_issue_facts_v, vault.document_checklist_facts_v, vault.prior_degree_facts_v FROM ops_api;
REVOKE SELECT, INSERT ON compliance.checkout_attestation_log FROM ops_api;
REVOKE SELECT ON compliance.chain_head FROM ops_api;
REVOKE INSERT ON commerce.refund_approval_request, commerce.settlement_obligation FROM ops_api;
REVOKE SELECT ON commerce."order", commerce.parent_pay_link, commerce.order_item, commerce.credit_head, commerce.credit_ledger, commerce.settlement_obligation,
  commerce.refund_approval_request, commerce.settlement_resolution_audit, commerce.promo_code, commerce.cac_payout, commerce.price_set,
  commerce.price_campaign FROM ops_api;
REVOKE SELECT, INSERT, UPDATE ON apps.due_timer FROM ops_api;
REVOKE SELECT, INSERT ON apps.wiki_curator_request FROM ops_api;
REVOKE SELECT, UPDATE ON apps.application, apps.checklist_item, apps.document_correction_request FROM ops_api;
REVOKE SELECT, UPDATE ON apps.slot_group FROM ops_api;
REVOKE SELECT ON apps.compiled_blueprint FROM ops_api;
REVOKE SELECT ON commerce.fraud_identity_signal FROM ops_api;
REVOKE SELECT ON identity.applicant FROM ops_api;
REVOKE USAGE ON SCHEMA apps, commerce, compliance, identity, msg, vault, wiki FROM ops_api;

RESET ROLE;

-- the login holds app_core again, WITH INHERIT TRUE, SET FALSE (the T7 state db:dev-roles used to create): a rollback of the role split is a SECURITY_DOWNGRADE and says so
ALTER ROLE ops_api INHERIT;
DO $roles$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'ops_api_server') THEN
    GRANT app_core TO ops_api_server WITH INHERIT TRUE, SET FALSE;
    RAISE WARNING 'SECURITY_DOWNGRADE: ops_api_server inherits app_core again (0034 down)';
  END IF;
END $roles$;
