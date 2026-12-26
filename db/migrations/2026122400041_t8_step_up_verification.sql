-- migrate:up
-- T8 P13b (ENG-T8 M-2, M-5, D-1; ARCHITECT-R3-STEPUP-RULING, ARCHITECT-D1-L0-RULING). 0001-0040 are FROZEN; this only adds.
--   1  ops: the ops-api SUBMITS a step-up assertion, the core (app_core) checks its signature and RECORDS the result, and ops.consume_webauthn_challenge refuses a STEP_UP the core has not passed.
--      LOGIN is unchanged: it opens no step-up action, and the auditor of 0023 stays as the backstop for both.
--   2  every definer and trigger that consumes a step-up recomputes the hash of the payload that was signed from its own arguments. Two take an argument more (the signed reason), so their old
--      signatures are dropped: an unbound overload would be the hole itself. The columns of a sibling override and of a document grant that the signed payload does not carry must equal what the
--      database knows about the signed order or document.
--   3  what the ops-api login may insert into the attestation log, the outbox and the timers is fenced to the shapes its own routes write, and so is what it may change on a timer.
--   4  compliance.applicant_vat_evidence_link stays and app_core loses it: nothing writes or reads it since T8 P11, but the evidence rows it names reach their student only through it, so
--      compliance.redact_for_account_delete still needs it to erase them.
--   5  ops.terminate_ops_l0_holder: the one act of the L0 watchdog, owned by a role that holds pg_signal_backend and nothing else.
-- N-1, FAIL CLOSED: the step-up actions need this migration, the new core and the new ops-api. From this migration until both are up every step-up action answers 403 and consumes nothing; sign-in,
-- reads, writes without a step-up and the whole public site go on. There is deliberately no switch that would let an unverified step-up through meanwhile.
SET LOCAL ROLE migrator;

-- 1. ------------------------------------------------------------------------------------------------------------------------------
-- The digest of exactly the bytes a signature was checked over: each part is preceded by its length, so no two assertions share a digest by moving a byte from one part to the next.
CREATE FUNCTION ops.assertion_sha256(p_client_data_json bytea, p_authenticator_data bytea, p_signature bytea) RETURNS character
    LANGUAGE sql IMMUTABLE STRICT
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT encode(sha256(int4send(octet_length(p_client_data_json)) || p_client_data_json || int4send(octet_length(p_authenticator_data)) || p_authenticator_data
                       || int4send(octet_length(p_signature)) || p_signature), 'hex')::character(64) $$;
REVOKE ALL ON FUNCTION ops.assertion_sha256(bytea, bytea, bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ops.assertion_sha256(bytea, bytea, bytea) TO app_core, ops_api;

-- Both tables live and die with their challenge (the ops-api purges an unspent one an hour after it expired, a spent one after 30 days). The evidence of a consumed step-up is
-- ops.admin_webauthn_assertion, as before.
CREATE TABLE ops.step_up_submission (
  challenge_sha256   character(64) NOT NULL REFERENCES ops.admin_webauthn_challenge (challenge_sha256) ON DELETE CASCADE,
  credential_id      bytea NOT NULL CHECK (octet_length(credential_id) BETWEEN 1 AND 1023),
  assertion_sha256   character(64) NOT NULL,
  action_type        text NOT NULL,
  client_data_json   bytea NOT NULL CHECK (octet_length(client_data_json) BETWEEN 32 AND 4096),
  authenticator_data bytea NOT NULL CHECK (octet_length(authenticator_data) BETWEEN 37 AND 1024),
  signature          bytea NOT NULL CHECK (octet_length(signature) BETWEEN 8 AND 1024),
  submitted_at       timestamptz NOT NULL,
  expires_at         timestamptz NOT NULL,
  PRIMARY KEY (challenge_sha256, credential_id, assertion_sha256)
);
CREATE INDEX ix_step_up_submission_expires ON ops.step_up_submission (expires_at);

CREATE TABLE ops.step_up_verification (
  challenge_sha256 character(64) NOT NULL,
  credential_id    bytea NOT NULL,
  assertion_sha256 character(64) NOT NULL,
  verdict          text NOT NULL CHECK (verdict IN ('PASS', 'FAIL')),
  reason_code      text NOT NULL CHECK (reason_code ~ '^[A-Z][A-Z0-9_]{2,63}$'),
  verified_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (challenge_sha256, credential_id, assertion_sha256),
  FOREIGN KEY (challenge_sha256, credential_id, assertion_sha256)
    REFERENCES ops.step_up_submission (challenge_sha256, credential_id, assertion_sha256) ON DELETE CASCADE,
  CONSTRAINT chk_suv_reason CHECK ((verdict = 'PASS') = (reason_code = 'SIGNATURE_VALID'))
);

-- What the ops-api cannot say: the digest, the action and the lifetime are read from the bytes and from the live challenge.
CREATE FUNCTION ops.guard_step_up_submission() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  SELECT c.action_type, c.expires_at INTO NEW.action_type, NEW.expires_at FROM ops.admin_webauthn_challenge c
   WHERE c.challenge_sha256 = NEW.challenge_sha256 AND c.purpose = 'STEP_UP' AND c.consumed_at IS NULL AND c.expires_at > now();
  IF NOT FOUND THEN RAISE EXCEPTION 'STEP_UP_SUBMISSION_NOT_LIVE' USING ERRCODE = '42501'; END IF;
  NEW.assertion_sha256 := ops.assertion_sha256(NEW.client_data_json, NEW.authenticator_data, NEW.signature);
  NEW.submitted_at := now();
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ops.guard_step_up_submission() FROM PUBLIC;

CREATE TRIGGER trg_sus_insert_guard BEFORE INSERT ON ops.step_up_submission FOR EACH ROW EXECUTE FUNCTION ops.guard_step_up_submission();
CREATE TRIGGER trg_sus_no_update BEFORE UPDATE ON ops.step_up_submission FOR EACH ROW EXECUTE FUNCTION ops.forbid_audit_mutation();
-- the guard of the auditor's verdicts (0023): no session of the ops-api writes one, whatever role it has assumed
CREATE TRIGGER trg_suv_insert_guard BEFORE INSERT ON ops.step_up_verification FOR EACH ROW EXECUTE FUNCTION ops.guard_assertion_verdict_insert();
CREATE TRIGGER trg_suv_no_update BEFORE UPDATE ON ops.step_up_verification FOR EACH ROW EXECUTE FUNCTION ops.forbid_audit_mutation();

GRANT INSERT (challenge_sha256, credential_id, client_data_json, authenticator_data, signature) ON ops.step_up_submission TO ops_api;
GRANT SELECT ON ops.step_up_submission TO app_core;
GRANT SELECT, INSERT ON ops.step_up_verification TO app_core;
GRANT SELECT ON ops.step_up_verification TO ops_api;

CREATE OR REPLACE FUNCTION ops.consume_webauthn_challenge(p_challenge_sha character, p_purpose text, p_admin_id uuid, p_credential_id bytea, p_new_sign_count bigint, p_client_data_json bytea, p_authenticator_data bytea, p_signature bytea) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE v_c ops.admin_webauthn_challenge%ROWTYPE; v_role text; v_status text; v_cd jsonb; v_chal text; v_chal_sha text;
        v_flags integer; v_count bigint;
BEGIN
  IF p_challenge_sha IS NULL OR p_purpose IS NULL OR p_purpose NOT IN ('LOGIN', 'STEP_UP') OR p_admin_id IS NULL OR p_credential_id IS NULL
     OR p_new_sign_count IS NULL OR p_new_sign_count NOT BETWEEN 0 AND 4294967295
     OR p_client_data_json IS NULL OR pg_catalog.octet_length(p_client_data_json) NOT BETWEEN 32 AND 4096
     OR p_authenticator_data IS NULL OR pg_catalog.octet_length(p_authenticator_data) NOT BETWEEN 37 AND 1024
     OR p_signature IS NULL OR pg_catalog.octet_length(p_signature) NOT BETWEEN 8 AND 1024 THEN
    RAISE EXCEPTION 'WEBAUTHN_CONSUME_ARGS_INVALID' USING ERRCODE = '22023'; END IF;
  SELECT * INTO v_c FROM ops.admin_webauthn_challenge c
   WHERE c.challenge_sha256 = p_challenge_sha AND c.purpose = p_purpose FOR UPDATE;
  IF NOT FOUND OR v_c.consumed_at IS NOT NULL OR v_c.expires_at <= pg_catalog.now() THEN
    RAISE EXCEPTION 'CHALLENGE_NOT_LIVE' USING ERRCODE = '42501'; END IF;
  IF v_c.admin_user_id IS DISTINCT FROM p_admin_id AND NOT (p_purpose = 'LOGIN' AND v_c.admin_user_id IS NULL) THEN
    RAISE EXCEPTION 'CHALLENGE_ADMIN_MISMATCH' USING ERRCODE = '42501'; END IF;
  SELECT u.role, u.status INTO v_role, v_status
    FROM ops.admin_credential k JOIN ops.admin_user u ON u.id = k.admin_user_id
   WHERE k.credential_id = p_credential_id AND k.admin_user_id = p_admin_id AND k.revoked_at IS NULL;
  IF NOT FOUND OR v_status <> 'ACTIVE' THEN RAISE EXCEPTION 'CREDENTIAL_NOT_USABLE' USING ERRCODE = '42501'; END IF;
  IF p_purpose = 'STEP_UP' AND NOT ops.role_may(v_role, v_c.action_type) THEN
    RAISE EXCEPTION 'STEP_UP_CAPABILITY_NOT_GRANTED' USING ERRCODE = '42501'; END IF;
  BEGIN                                                          -- clientDataJSON must carry THIS challenge
    v_cd := pg_catalog.convert_from(p_client_data_json, 'UTF8')::jsonb;
    IF pg_catalog.jsonb_typeof(v_cd) = 'object' THEN v_chal := v_cd ->> 'challenge'; END IF;
    IF v_chal ~ '^[A-Za-z0-9_-]{16,128}$' THEN
      v_chal_sha := pg_catalog.encode(pg_catalog.sha256(pg_catalog.decode(pg_catalog.rpad(pg_catalog.translate(v_chal, '-_', '+/'),
                      ((pg_catalog.length(v_chal) + 3) / 4) * 4, '='), 'base64')), 'hex');
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'WEBAUTHN_CLIENT_DATA_INVALID' USING ERRCODE = '42501';
  END;
  IF v_chal_sha IS DISTINCT FROM p_challenge_sha::text OR (v_cd ->> 'type') IS DISTINCT FROM 'webauthn.get' THEN
    RAISE EXCEPTION 'WEBAUTHN_CHALLENGE_UNBOUND' USING ERRCODE = '42501'; END IF;
  v_flags := pg_catalog.get_byte(p_authenticator_data, 32);      -- authenticatorData: rpIdHash[0..31] flags[32] signCount[33..36] BE
  v_count := (pg_catalog.get_byte(p_authenticator_data, 33)::bigint << 24) | (pg_catalog.get_byte(p_authenticator_data, 34)::bigint << 16)
           | (pg_catalog.get_byte(p_authenticator_data, 35)::bigint << 8) | pg_catalog.get_byte(p_authenticator_data, 36)::bigint;
  IF (v_flags & 5) <> 5 OR v_count <> p_new_sign_count THEN     -- UP (0x01) and UV (0x04)
    RAISE EXCEPTION 'WEBAUTHN_AUTHENTICATOR_DATA_INVALID' USING ERRCODE = '42501'; END IF;
  -- T8 P13b (M-2): the caller's word is not enough. The core, a login the ops-api cannot act as, has checked the signature of exactly these bytes by this credential
  IF p_purpose = 'STEP_UP' AND NOT EXISTS (
       SELECT 1 FROM ops.step_up_verification v
        WHERE v.challenge_sha256 = p_challenge_sha AND v.credential_id = p_credential_id AND v.verdict = 'PASS'
          AND v.assertion_sha256 = ops.assertion_sha256(p_client_data_json, p_authenticator_data, p_signature)) THEN
    RAISE EXCEPTION 'STEP_UP_NOT_VERIFIED' USING ERRCODE = '42501'; END IF;
  PERFORM ops.fn_advance_credential_counter(p_credential_id, p_new_sign_count);   -- raises 42501 WEBAUTHN_COUNTER_REJECTED
  UPDATE ops.admin_webauthn_challenge SET consumed_at = pg_catalog.now() WHERE challenge_sha256 = p_challenge_sha;
  INSERT INTO ops.admin_webauthn_assertion (challenge_sha256, purpose, admin_user_id, action_type, payload_sha256, credential_id,
                                            asserted_sign_count, client_data_json, authenticator_data, signature)
  VALUES (p_challenge_sha, p_purpose, p_admin_id, v_c.action_type, v_c.payload_sha256, p_credential_id,
          p_new_sign_count, p_client_data_json, p_authenticator_data, p_signature);      -- 23505 = replay after purge
  RETURN v_role;
END $_$;

-- 2. ------------------------------------------------------------------------------------------------------------------------------
-- The proof every consumer asks for: the step-up was consumed in this transaction by this admin for this action (assert_step_up_in_tx), AND what was signed is p_payload, the canonical JSON
-- (kernel canonicalJson: keys in code-point order, no spaces) that the caller rebuilt from its own arguments. A NULL payload matches nothing.
CREATE FUNCTION ops.assert_step_up_bound(p_admin_id uuid, p_challenge_sha character, p_action text, p_payload text) RETURNS text
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE v_role text;
BEGIN
  v_role := ops.assert_step_up_in_tx(p_admin_id, p_challenge_sha, p_action);
  IF NOT EXISTS (SELECT 1 FROM ops.admin_webauthn_challenge c
                  WHERE c.challenge_sha256 = p_challenge_sha AND c.payload_sha256 = encode(sha256(convert_to(p_payload, 'UTF8')), 'hex')) THEN
    RAISE EXCEPTION 'STEP_UP_PAYLOAD_MISMATCH' USING ERRCODE = '42501'; END IF;
  RETURN v_role;
END $$;
REVOKE ALL ON FUNCTION ops.assert_step_up_bound(uuid, character, text, text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION commerce.api_enqueue_mail(p_admin_id uuid, p_challenge_sha character, p_source_obligation_id uuid, p_template text) RETURNS TABLE(obligation_id uuid, inserted boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  PERFORM ops.assert_step_up_bound(p_admin_id, p_challenge_sha, 'OPS_MAIL_RESEND', format('{"source_obligation_id":%s,"template":%s}', to_json(p_source_obligation_id::text)::text, to_json(p_template)::text));
  RETURN QUERY SELECT m.obligation_id, m.inserted FROM commerce.ops_enqueue_mail(p_source_obligation_id, p_template) m;
END $$;

DROP FUNCTION commerce.api_mint_promo(uuid, character, text, text, text, bigint);
CREATE FUNCTION commerce.api_mint_promo(p_admin_id uuid, p_challenge_sha character, p_code text, p_kind text, p_beneficiary_ref text, p_bounty_cents bigint, p_reason text) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE v_n integer;
BEGIN
  -- an absent bounty is an absent key of the signed payload, never a null
  PERFORM ops.assert_step_up_bound(p_admin_id, p_challenge_sha, 'PROMO_MINT', format('{"beneficiary_ref":%s,"code":%s,"kind":%s%s,"reason":%s}',
    to_json(p_beneficiary_ref)::text, to_json(p_code)::text, to_json(p_kind)::text, CASE WHEN p_bounty_cents IS NOT NULL THEN format(',"partner_bounty_cents":%s', p_bounty_cents) END, to_json(p_reason)::text));
  IF p_kind IS NULL OR p_kind NOT IN ('IELTS_PARTNER', 'AMBASSADOR') THEN
    RAISE EXCEPTION 'PROMO_KIND_INVALID' USING ERRCODE = '22023'; END IF;
  INSERT INTO commerce.promo_code (code, kind, beneficiary_ref, partner_bounty_cents)
    VALUES (p_code, p_kind, p_beneficiary_ref, p_bounty_cents) ON CONFLICT (code) DO NOTHING;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN CASE WHEN v_n = 1 THEN 'MINTED' ELSE 'CODE_TAKEN' END;
END $$;
REVOKE ALL ON FUNCTION commerce.api_mint_promo(uuid, character, text, text, text, bigint, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commerce.api_mint_promo(uuid, character, text, text, text, bigint, text) TO ops_api;

-- p_payee_verified is what was signed, for every action (a CLAIM used to pass NULL); only a SETTLE records it.
CREATE OR REPLACE FUNCTION commerce.api_resolve_obligation(p_admin_id uuid, p_challenge_sha character, p_obligation_id uuid, p_action text, p_expected_updated_at timestamp with time zone, p_expected_attempts integer, p_resolution text, p_external_ref text, p_note_code text, p_ticket_ref text, p_payee_verified boolean) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE v_o commerce.settlement_obligation%ROWTYPE; v_note text; v_prefix text;
BEGIN
  PERFORM ops.assert_step_up_bound(p_admin_id, p_challenge_sha, 'SETTLEMENT_RESOLVE', format(   -- A': live capability included
    '{"action":%s,"external_ref":%s,"note_code":%s,"obligation_id":%s,"payee_verified_same_as_payer":%s,"resolution":%s,"ticket_ref":%s}',
    to_json(p_action)::text, coalesce(to_json(p_external_ref)::text, 'null'), to_json(p_note_code)::text, to_json(p_obligation_id::text)::text, to_json(p_payee_verified)::text,
    coalesce(to_json(p_resolution)::text, 'null'), coalesce(to_json(p_ticket_ref)::text, 'null')));
  IF p_action IS NULL OR p_action NOT IN ('CLAIM', 'ABORT_CLAIM', 'SETTLE')
     OR p_expected_updated_at IS NULL OR p_expected_attempts IS NULL OR p_note_code IS NULL
     OR (p_ticket_ref IS NOT NULL AND p_ticket_ref !~ '^OPS-[0-9]{1,8}$') THEN
    RAISE EXCEPTION 'RESOLUTION_ARGS_INVALID' USING ERRCODE = '22023'; END IF;
  IF p_action = 'SETTLE' THEN
    IF p_resolution IS NULL OR p_external_ref IS NULL OR p_payee_verified IS NULL
       OR p_resolution NOT IN ('PAID_MANUALLY', 'SETTLED_VIA_CHARGEBACK', 'DISPUTE_WON_REFUND_ISSUED',
                               'UNKNOWN_ORDER_REFUNDED', 'UNKNOWN_ORDER_RETAINED') THEN
      RAISE EXCEPTION 'RESOLUTION_ARGS_INVALID' USING ERRCODE = '22023'; END IF;
  ELSIF p_resolution IS NOT NULL OR p_external_ref IS NOT NULL OR p_ticket_ref IS NOT NULL
        OR p_note_code <> (CASE p_action WHEN 'CLAIM' THEN 'CLAIM_FOR_WIRE_EXECUTION' ELSE 'CLAIM_RELEASED_BY_OPERATOR' END) THEN   -- parenthesised: plpgsql ends an IF condition at the first THEN, including the CASE's
    RAISE EXCEPTION 'RESOLUTION_ARGS_INVALID' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_o FROM commerce.settlement_obligation s WHERE s.id = p_obligation_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'OBLIGATION_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  -- H1-GATE-A
  IF v_o.status = 'AWAITING_APPROVAL' THEN RAISE EXCEPTION 'OBLIGATION_AWAITING_APPROVAL' USING ERRCODE = '42501'; END IF;
  -- /H1-GATE-A
  IF v_o.updated_at <> p_expected_updated_at OR v_o.attempts <> p_expected_attempts THEN
    RAISE EXCEPTION 'STALE_SNAPSHOT' USING ERRCODE = '55000'; END IF;
  -- H1-GATE-B
  IF p_action = 'ABORT_CLAIM' THEN
    IF v_o.ops_resolution IS NULL THEN RAISE EXCEPTION 'NOT_CLAIMED' USING ERRCODE = '55000'; END IF;
    IF v_o.ops_resolution <> 'CLAIM_IN_PROGRESS' THEN RAISE EXCEPTION 'ALREADY_RESOLVED' USING ERRCODE = '55000'; END IF;
  ELSE
    IF p_action = 'CLAIM' AND v_o.ops_resolution = 'CLAIM_IN_PROGRESS' THEN RAISE EXCEPTION 'ALREADY_CLAIMED' USING ERRCODE = '55000'; END IF;
    IF p_action = 'SETTLE' AND v_o.ops_resolution IS NULL THEN RAISE EXCEPTION 'NOT_CLAIMED' USING ERRCODE = '55000'; END IF;
    IF v_o.ops_resolution IS NOT NULL AND v_o.ops_resolution <> 'CLAIM_IN_PROGRESS' THEN
      RAISE EXCEPTION 'ALREADY_RESOLVED' USING ERRCODE = '55000'; END IF;
    IF v_o.status <> 'MANUAL_PAYOUT_REQUIRED' THEN RAISE EXCEPTION 'NOT_MANUAL_PAYOUT_REQUIRED' USING ERRCODE = '55000'; END IF;
  END IF;
  -- /H1-GATE-B
  IF p_action = 'SETTLE' THEN                                    -- the deterministic half of domain/resolution.ts RULES (vendor facts stay in TS prepare)
    v_note := CASE p_resolution WHEN 'PAID_MANUALLY' THEN 'BANK_TRANSFER_CONFIRMED_BY_FINANCE'
                                WHEN 'SETTLED_VIA_CHARGEBACK' THEN 'CHARGEBACK_LOSS_ACCEPTED'
                                WHEN 'DISPUTE_WON_REFUND_ISSUED' THEN 'STRIPE_REFUND_CONFIRMED_ON_DASHBOARD'
                                ELSE 'DUPLICATE_OR_TEST_UNKNOWN_ORDER' END;
    v_prefix := CASE p_resolution WHEN 'PAID_MANUALLY' THEN '^(wise:|lhv:)' WHEN 'SETTLED_VIA_CHARGEBACK' THEN '^dp_'
                                  WHEN 'UNKNOWN_ORDER_RETAINED' THEN '^pi_' ELSE '^re_' END;
    IF p_note_code <> v_note THEN RAISE EXCEPTION 'NOTE_CODE_MISMATCH' USING ERRCODE = '55000'; END IF;
    IF p_external_ref !~ v_prefix THEN RAISE EXCEPTION 'EXTERNAL_REF_PREFIX_MISMATCH' USING ERRCODE = '55000'; END IF;
    IF p_resolution IN ('UNKNOWN_ORDER_REFUNDED', 'UNKNOWN_ORDER_RETAINED') THEN
      IF v_o.order_id IS NOT NULL THEN RAISE EXCEPTION 'RESOLUTION_REQUIRES_NO_ORDER' USING ERRCODE = '55000'; END IF;
    ELSIF v_o.order_id IS NULL THEN RAISE EXCEPTION 'RESOLUTION_REQUIRES_ORDER' USING ERRCODE = '55000';
    END IF;
    IF p_resolution = 'PAID_MANUALLY' AND v_o.kind NOT IN ('FULL_REFUND', 'PARTIAL_REFUND') THEN
      RAISE EXCEPTION 'RESOLUTION_KIND_MISMATCH' USING ERRCODE = '55000'; END IF;
    IF p_resolution = 'PAID_MANUALLY' AND p_payee_verified IS NOT TRUE THEN
      RAISE EXCEPTION 'PAYEE_NOT_VERIFIED' USING ERRCODE = '55000'; END IF;
  END IF;
  INSERT INTO commerce.settlement_resolution_audit
    (obligation_id, action, operator_id, resolution, external_ref, note_code, ticket_ref, payee_verified_same_as_payer)
  VALUES (p_obligation_id, p_action, p_admin_id::text, p_resolution, p_external_ref, p_note_code, p_ticket_ref, p_action = 'SETTLE' AND p_payee_verified);
  IF p_action = 'CLAIM' THEN
    UPDATE commerce.settlement_obligation SET ops_resolution = 'CLAIM_IN_PROGRESS', updated_at = pg_catalog.now() WHERE id = p_obligation_id;
  ELSIF p_action = 'ABORT_CLAIM' THEN
    UPDATE commerce.settlement_obligation SET ops_resolution = NULL, updated_at = pg_catalog.now() WHERE id = p_obligation_id;
  ELSE
    UPDATE commerce.settlement_obligation
       SET status = 'SUCCEEDED', ops_resolution = p_resolution, consecutive_failures = 0, last_error = NULL, updated_at = pg_catalog.now()
     WHERE id = p_obligation_id;
  END IF;
END $_$;

CREATE OR REPLACE FUNCTION compliance.api_redact_order_pii(p_admin_id uuid, p_challenge_sha character, p_order_id uuid, p_reason text) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  PERFORM ops.assert_step_up_bound(p_admin_id, p_challenge_sha, 'ORDER_PII_REDACT', format('{"order_id":%s,"reason":%s}', to_json(p_order_id::text)::text, to_json(p_reason)::text));
  RETURN compliance.redact_order_pii(p_order_id, p_reason);
END $$;

CREATE OR REPLACE FUNCTION fb.fn_redact_comment(p_event_id uuid, p_admin_id uuid, p_challenge_sha character, p_reason text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  PERFORM ops.assert_step_up_bound(p_admin_id, p_challenge_sha, 'FEEDBACK_COMMENT_REDACT', format('{"event_id":%s,"reason":%s}', to_json(p_event_id::text)::text, to_json(p_reason)::text));
  IF p_reason IS NULL OR pg_catalog.char_length(pg_catalog.btrim(p_reason)) < 3 THEN
    RAISE EXCEPTION 'REDACTION_REASON_TOO_SHORT' USING ERRCODE = '22023'; END IF;
  UPDATE fb.ai_feedback_event SET comment_redacted = '[REMOVED]'
   WHERE id = p_event_id AND comment_redacted IS NOT NULL AND comment_redacted <> '[REMOVED]';
  RETURN FOUND;
END $$;

-- p_minor_ack_at is the signed text: a timestamptz would not give the same characters back.
DROP FUNCTION identity.api_correct_applicant_profile(uuid, character, uuid, date, character, character, timestamp with time zone, character);
CREATE FUNCTION identity.api_correct_applicant_profile(p_admin_id uuid, p_challenge_sha character, p_applicant_id uuid, p_dob date, p_citizenship character, p_residence character, p_minor_ack_at text, p_minor_copy_sha256 character, p_reason text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  PERFORM ops.assert_step_up_bound(p_admin_id, p_challenge_sha, 'PROFILE_CORRECTION', format(
    '{"applicant_id":%s,"citizenship_country":%s,"dob":%s,"minor_notice_ack_at":%s,"minor_notice_copy_sha256":%s,"reason":%s,"residence_country":%s}',
    to_json(p_applicant_id::text)::text, to_json(p_citizenship::text)::text, to_json(to_char(p_dob, 'YYYY-MM-DD'))::text, coalesce(to_json(p_minor_ack_at)::text, 'null'),
    coalesce(to_json(p_minor_copy_sha256::text)::text, 'null'), to_json(p_reason)::text, to_json(p_residence::text)::text));
  PERFORM identity.ops_correct_applicant_profile(p_applicant_id, p_dob, p_citizenship, p_residence, p_minor_ack_at::timestamptz, p_minor_copy_sha256);
END $$;
REVOKE ALL ON FUNCTION identity.api_correct_applicant_profile(uuid, character, uuid, date, character, character, text, character, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION identity.api_correct_applicant_profile(uuid, character, uuid, date, character, character, text, character, text) TO ops_api;

CREATE OR REPLACE FUNCTION ops.guard_break_glass_grant() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE v_role text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.granted_at := pg_catalog.now(); NEW.revoked_at := NULL;
    v_role := CASE NEW.target_kind
      WHEN 'APPLICANT_PII' THEN ops.assert_step_up_bound(NEW.admin_user_id, NEW.step_up_challenge_sha256, 'BREAK_GLASS_APPLICANT_PII',
        format('{"applicant_id":%s,"reason":%s}', to_json(NEW.applicant_id::text)::text, to_json(NEW.reason)::text))
      ELSE ops.assert_step_up_bound(NEW.admin_user_id, NEW.step_up_challenge_sha256, 'BREAK_GLASS_DOCUMENT',
        format('{"document_id":%s,"reason":%s}', to_json(NEW.document_id::text)::text, to_json(NEW.reason)::text)) END;
    IF v_role NOT IN ('SUPER_ADMIN', 'OPS_MANAGER') THEN RAISE EXCEPTION 'BREAK_GLASS_ROLE' USING ERRCODE = '42501'; END IF;  -- L3
    -- the signature names the document only: the student the access is recorded against is the document's owner
    IF NEW.target_kind = 'DOCUMENT' AND NOT EXISTS (SELECT 1 FROM vault.document d WHERE d.id = NEW.document_id AND d.applicant_id = NEW.applicant_id) THEN
      RAISE EXCEPTION 'BREAK_GLASS_NOT_THE_OWNER' USING ERRCODE = '42501'; END IF;
    RETURN NEW;
  END IF;
  IF OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL
     OR (pg_catalog.to_jsonb(NEW) - 'revoked_at') IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - 'revoked_at') THEN
    RAISE EXCEPTION 'BREAK_GLASS_REVOKE_ONCE' USING ERRCODE = '42501'; END IF;
  NEW.revoked_at := pg_catalog.now();
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION ops.guard_feature_flag_step_up() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF current_user = 'migrator' THEN RETURN NEW; END IF;
  IF NOT EXISTS (SELECT 1 FROM ops.admin_webauthn_challenge c JOIN ops.admin_user u ON u.id = c.admin_user_id
                  WHERE c.admin_user_id = NEW.updated_by_admin_id AND c.purpose = 'STEP_UP' AND c.consumed_at = pg_catalog.now()
                    AND c.action_type = CASE NEW.flag_key WHEN 'crawler.paused' THEN 'CRAWLER_PAUSE_SET' ELSE 'FLAG_SET' END
                    AND c.payload_sha256 = encode(sha256(convert_to(format('{"enabled":%s,"flag_key":%s,"reason":%s}',
                          to_json(NEW.enabled)::text, to_json(NEW.flag_key)::text, to_json(NEW.reason)::text), 'UTF8')), 'hex')
                    AND u.status = 'ACTIVE' AND ops.role_may(u.role, c.action_type)) THEN
    RAISE EXCEPTION 'FLAG_STEP_UP_MISSING' USING ERRCODE = '42501'; END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION ops.guard_sibling_card_override() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  NEW.created_at := pg_catalog.now();
  PERFORM ops.assert_step_up_bound(NEW.admin_user_id, NEW.step_up_challenge_sha256, 'SIBLING_CARD_OVERRIDE',
    format('{"order_id":%s,"reason":%s}', to_json(NEW.order_id::text)::text, to_json(NEW.reason)::text));   -- table-driven, no floor
  -- the signature names the order only: the cap counts card x season x passport, so all three are the ones the database holds for that order's buyer (no signal: refused)
  IF NOT EXISTS (SELECT 1 FROM commerce."order" o JOIN commerce.fraud_identity_signal s ON s.applicant_id = o.applicant_id
                  WHERE o.id = NEW.order_id AND o.season_code = NEW.admission_season
                    AND s.card_fingerprint_hmac = NEW.stripe_card_fingerprint_hmac AND s.icao_mrz_hmac = NEW.distinct_passport_hmac) THEN
    RAISE EXCEPTION 'SIBLING_OVERRIDE_NOT_THE_BUYERS' USING ERRCODE = '42501'; END IF;
  RETURN NEW;
END $$;

-- 3. ------------------------------------------------------------------------------------------------------------------------------
-- The fences read the LOGIN (session_user), like commerce.guard_so_ops_insert: a definer or an assumed role does not leave the ops-api's session.
CREATE FUNCTION ops.session_is_ops_api() RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT pg_has_role(session_user, 'ops_api', 'MEMBER')
     AND NOT EXISTS (SELECT 1 FROM pg_roles r WHERE r.rolname = session_user AND r.rolsuper) $$;   -- a superuser login is the operator's, not the ops-api's
REVOKE ALL ON FUNCTION ops.session_is_ops_api() FROM PUBLIC;

CREATE FUNCTION compliance.guard_attestation_ops_insert() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF NEW.kind IS DISTINCT FROM 'STAGE6_SUBMITTED' AND ops.session_is_ops_api() THEN
    RAISE EXCEPTION 'ATTESTATION_KIND_FORBIDDEN' USING ERRCODE = '42501'; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION compliance.guard_attestation_ops_insert() FROM PUBLIC;
CREATE TRIGGER trg_attestation_ops_guard BEFORE INSERT ON compliance.checkout_attestation_log FOR EACH ROW EXECUTE FUNCTION compliance.guard_attestation_ops_insert();

-- The Telegram push of one stored staff message to its own student. The keys are fixed too: a free idempotency or group key could squat on the key of a receipt and suppress it.
CREATE FUNCTION msg.guard_outbox_ops_insert() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE v_message text;
BEGIN
  IF NOT ops.session_is_ops_api() THEN RETURN NEW; END IF;
  v_message := NEW.payload_json ->> 'conversation_message_id';
  IF NEW.channel = 'TELEGRAM' AND NEW.purpose = 'TRANSACTIONAL' AND NEW.recipient_role = 'APPLICANT' AND NEW.template_key = 'staff.message'
     AND NEW.recipient_override_ciphertext IS NULL AND NEW.delivery_group_key IS NULL AND NEW.order_id IS NULL AND NEW.application_id IS NULL
     AND NEW.payload_json = jsonb_build_object('conversation_message_id', v_message) AND NEW.idempotency_key = 'staff-tg:' || v_message
     AND v_message ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN
    PERFORM 1 FROM msg.conversation_message m WHERE m.id = v_message::uuid AND m.applicant_id = NEW.applicant_id AND m.direction = 'OUTBOUND_HUMAN';
    IF FOUND THEN RETURN NEW; END IF;
  END IF;
  RAISE EXCEPTION 'OUTBOX_ROW_FORBIDDEN' USING ERRCODE = '42501';
END $$;
REVOKE ALL ON FUNCTION msg.guard_outbox_ops_insert() FROM PUBLIC;
CREATE TRIGGER trg_outbox_ops_guard BEFORE INSERT ON msg.outbox FOR EACH ROW EXECUTE FUNCTION msg.guard_outbox_ops_insert();

-- The timers its routes arm. ON CONFLICT (dedupe_key) DO NOTHING would let a squatted row stand in for the real timer, so the key is pinned to the target and a credit expires when the ledger says so.
-- When a drive or a portal check runs is still the login's word.
CREATE FUNCTION apps.guard_due_timer_ops_insert() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE v_expires timestamptz;
BEGIN
  IF NOT ops.session_is_ops_api() THEN RETURN NEW; END IF;
  IF NEW.claimed_at IS NULL AND NEW.fired_at IS NULL AND NEW.cancelled_at IS NULL THEN
    CASE NEW.kind
      WHEN 'COMMERCE_DRIVE' THEN      -- every obligation an ops route enqueues
        IF NEW.dedupe_key = 'drive:' || NEW.target_id AND NEW.payload_json = '{}'::jsonb
           AND EXISTS (SELECT 1 FROM commerce.settlement_obligation s WHERE s.id = NEW.target_id) THEN RETURN NEW; END IF;
      WHEN 'CREDIT_EXPIRY' THEN       -- sibling-hold release (keyed by the root), settlement of a failed order's refund (keyed by the released head, whose expiry can be later than the root's)
        SELECT k.expires_at INTO v_expires FROM commerce.credit_ledger r JOIN commerce.credit_ledger k ON k.root_id = r.id
         WHERE r.id = NEW.target_id AND r.root_id = r.id AND NEW.dedupe_key = 'credit-expiry:' || k.id
           AND (k.id = r.id OR EXISTS (SELECT 1 FROM commerce.credit_head h WHERE h.id = k.id));
        IF v_expires IS NOT NULL AND NEW.payload_json = '{}'::jsonb THEN
          NEW.run_at := v_expires;    -- assigned, not compared: the application's clock value has no microseconds, and an early timer would fire as a no-op and never be armed again
          RETURN NEW;
        END IF;
      WHEN 'PORTAL_CHECK_7D' THEN     -- an operator records a submission
        IF NEW.dedupe_key = 'portal-check:' || NEW.target_id || ':1' AND NEW.payload_json = '{"n":1}'::jsonb AND NEW.run_at > now()
           AND EXISTS (SELECT 1 FROM apps.application a WHERE a.id = NEW.target_id AND a.status = 'SUBMITTED') THEN RETURN NEW; END IF;
      ELSE NULL;
    END CASE;
  END IF;
  RAISE EXCEPTION 'DUE_TIMER_ROW_FORBIDDEN' USING ERRCODE = '42501';
END $$;
REVOKE ALL ON FUNCTION apps.guard_due_timer_ops_insert() FROM PUBLIC;
CREATE TRIGGER trg_due_timer_ops_guard BEFORE INSERT ON apps.due_timer FOR EACH ROW EXECUTE FUNCTION apps.guard_due_timer_ops_insert();

-- Its grant is UPDATE (run_at, fired_at, cancelled_at) on every row. A timer is ended once; only the settlement drive is pulled forward or closed by an operator, and only the timers of an application are
-- cancelled (it was submitted, or closed as ineligible). A purge, a payment window or a credit expiry is none of its business.
CREATE FUNCTION apps.guard_due_timer_ops_update() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF NOT ops.session_is_ops_api() THEN RETURN NEW; END IF;
  IF (NEW.run_at IS DISTINCT FROM OLD.run_at AND OLD.kind <> 'COMMERCE_DRIVE')
     OR (NEW.fired_at IS DISTINCT FROM OLD.fired_at AND (OLD.fired_at IS NOT NULL OR OLD.kind <> 'COMMERCE_DRIVE'))
     OR (NEW.cancelled_at IS DISTINCT FROM OLD.cancelled_at
         AND (OLD.cancelled_at IS NOT NULL OR OLD.kind NOT IN ('DEADLINE_14D', 'DEADLINE_72H', 'APP_DEADLINE', 'PORTAL_CHECK_7D', 'BLUEPRINT_COLD_ESCALATE'))) THEN
    RAISE EXCEPTION 'DUE_TIMER_UPDATE_FORBIDDEN' USING ERRCODE = '42501'; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION apps.guard_due_timer_ops_update() FROM PUBLIC;
CREATE TRIGGER trg_due_timer_ops_update_guard BEFORE UPDATE ON apps.due_timer FOR EACH ROW EXECUTE FUNCTION apps.guard_due_timer_ops_update();

-- 4. ------------------------------------------------------------------------------------------------------------------------------
REVOKE SELECT, INSERT ON compliance.applicant_vat_evidence_link FROM app_core;

-- 5. ------------------------------------------------------------------------------------------------------------------------------
-- Roles are cluster-wide and survive a down (as in 0017). The owner of the definer can signal a backend and do nothing else: no login, no member, no right on any schema once this migration is done.
-- migrator owns every other definer and must not hold pg_signal_backend, nor be a member of ops_api_server.
RESET ROLE;
DO $role$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ops_l0_watchdog') THEN
    CREATE ROLE ops_l0_watchdog NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END $role$;
GRANT pg_signal_backend TO ops_l0_watchdog;
GRANT ops_l0_watchdog TO CURRENT_USER;
SET LOCAL ROLE migrator;
GRANT USAGE, CREATE ON SCHEMA ops TO ops_l0_watchdog;
RESET ROLE;
SET LOCAL ROLE ops_l0_watchdog;
-- Ends the session of the ops-api that holds the commerce mutex (packages/db L0_ADVISORY_KEY = 7401, 1), in any mode, in this database. false: the pid is not such a session (any more).
CREATE FUNCTION ops.terminate_ops_l0_holder(p_pid integer) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
                  WHERE l.pid = p_pid AND l.locktype = 'advisory' AND l.classid = 7401 AND l.objid = 1 AND l.objsubid = 2 AND l.granted
                    AND l.database = (SELECT d.oid FROM pg_database d WHERE d.datname = current_database())
                    AND a.usename = 'ops_api_server') THEN
    RETURN false; END IF;
  RETURN pg_terminate_backend(p_pid);
END $$;
REVOKE ALL ON FUNCTION ops.terminate_ops_l0_holder(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ops.terminate_ops_l0_holder(integer) TO app_core;
RESET ROLE;
SET LOCAL ROLE migrator;
REVOKE ALL ON SCHEMA ops FROM ops_l0_watchdog;
RESET ROLE;
REVOKE ops_l0_watchdog FROM CURRENT_USER;

-- migrate:down
SET LOCAL ROLE migrator;
DROP FUNCTION ops.terminate_ops_l0_holder(integer);   -- by the owner of the schema; the role itself is cluster-wide and stays

GRANT SELECT, INSERT ON compliance.applicant_vat_evidence_link TO app_core;

DROP TRIGGER trg_due_timer_ops_update_guard ON apps.due_timer;
DROP FUNCTION apps.guard_due_timer_ops_update();
DROP TRIGGER trg_due_timer_ops_guard ON apps.due_timer;
DROP FUNCTION apps.guard_due_timer_ops_insert();
DROP TRIGGER trg_outbox_ops_guard ON msg.outbox;
DROP FUNCTION msg.guard_outbox_ops_insert();
DROP TRIGGER trg_attestation_ops_guard ON compliance.checkout_attestation_log;
DROP FUNCTION compliance.guard_attestation_ops_insert();
DROP FUNCTION ops.session_is_ops_api();

CREATE OR REPLACE FUNCTION ops.guard_sibling_card_override() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  NEW.created_at := pg_catalog.now();
  PERFORM ops.assert_step_up_in_tx(NEW.admin_user_id, NEW.step_up_challenge_sha256, 'SIBLING_CARD_OVERRIDE');   -- table-driven, no floor
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION ops.guard_feature_flag_step_up() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF current_user = 'migrator' THEN RETURN NEW; END IF;
  IF NOT EXISTS (SELECT 1 FROM ops.admin_webauthn_challenge c JOIN ops.admin_user u ON u.id = c.admin_user_id
                  WHERE c.admin_user_id = NEW.updated_by_admin_id AND c.purpose = 'STEP_UP' AND c.consumed_at = pg_catalog.now()
                    AND c.action_type = CASE NEW.flag_key WHEN 'crawler.paused' THEN 'CRAWLER_PAUSE_SET' ELSE 'FLAG_SET' END
                    AND u.status = 'ACTIVE' AND ops.role_may(u.role, c.action_type)) THEN
    RAISE EXCEPTION 'FLAG_STEP_UP_MISSING' USING ERRCODE = '42501'; END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION ops.guard_break_glass_grant() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE v_role text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.granted_at := pg_catalog.now(); NEW.revoked_at := NULL;
    v_role := ops.assert_step_up_in_tx(NEW.admin_user_id, NEW.step_up_challenge_sha256,
      CASE NEW.target_kind WHEN 'APPLICANT_PII' THEN 'BREAK_GLASS_APPLICANT_PII' ELSE 'BREAK_GLASS_DOCUMENT' END);
    IF v_role NOT IN ('SUPER_ADMIN', 'OPS_MANAGER') THEN RAISE EXCEPTION 'BREAK_GLASS_ROLE' USING ERRCODE = '42501'; END IF;  -- L3
    RETURN NEW;
  END IF;
  IF OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL
     OR (pg_catalog.to_jsonb(NEW) - 'revoked_at') IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - 'revoked_at') THEN
    RAISE EXCEPTION 'BREAK_GLASS_REVOKE_ONCE' USING ERRCODE = '42501'; END IF;
  NEW.revoked_at := pg_catalog.now();
  RETURN NEW;
END $$;

DROP FUNCTION identity.api_correct_applicant_profile(uuid, character, uuid, date, character, character, text, character, text);
CREATE FUNCTION identity.api_correct_applicant_profile(p_admin_id uuid, p_challenge_sha character, p_applicant_id uuid, p_dob date, p_citizenship character, p_residence character, p_minor_ack_at timestamp with time zone, p_minor_copy_sha256 character) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  PERFORM ops.assert_step_up_in_tx(p_admin_id, p_challenge_sha, 'PROFILE_CORRECTION');
  PERFORM identity.ops_correct_applicant_profile(p_applicant_id, p_dob, p_citizenship, p_residence, p_minor_ack_at, p_minor_copy_sha256);
END $$;
REVOKE ALL ON FUNCTION identity.api_correct_applicant_profile(uuid, character, uuid, date, character, character, timestamp with time zone, character) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION identity.api_correct_applicant_profile(uuid, character, uuid, date, character, character, timestamp with time zone, character) TO ops_api;

CREATE OR REPLACE FUNCTION fb.fn_redact_comment(p_event_id uuid, p_admin_id uuid, p_challenge_sha character, p_reason text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  PERFORM ops.assert_step_up_in_tx(p_admin_id, p_challenge_sha, 'FEEDBACK_COMMENT_REDACT');
  IF p_reason IS NULL OR pg_catalog.char_length(pg_catalog.btrim(p_reason)) < 3 THEN
    RAISE EXCEPTION 'REDACTION_REASON_TOO_SHORT' USING ERRCODE = '22023'; END IF;
  UPDATE fb.ai_feedback_event SET comment_redacted = '[REMOVED]'
   WHERE id = p_event_id AND comment_redacted IS NOT NULL AND comment_redacted <> '[REMOVED]';
  RETURN FOUND;
END $$;

CREATE OR REPLACE FUNCTION compliance.api_redact_order_pii(p_admin_id uuid, p_challenge_sha character, p_order_id uuid, p_reason text) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  PERFORM ops.assert_step_up_in_tx(p_admin_id, p_challenge_sha, 'ORDER_PII_REDACT');
  RETURN compliance.redact_order_pii(p_order_id, p_reason);
END $$;

CREATE OR REPLACE FUNCTION commerce.api_resolve_obligation(p_admin_id uuid, p_challenge_sha character, p_obligation_id uuid, p_action text, p_expected_updated_at timestamp with time zone, p_expected_attempts integer, p_resolution text, p_external_ref text, p_note_code text, p_ticket_ref text, p_payee_verified boolean) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE v_o commerce.settlement_obligation%ROWTYPE; v_note text; v_prefix text;
BEGIN
  PERFORM ops.assert_step_up_in_tx(p_admin_id, p_challenge_sha, 'SETTLEMENT_RESOLVE');     -- A': live capability included
  IF p_action IS NULL OR p_action NOT IN ('CLAIM', 'ABORT_CLAIM', 'SETTLE')
     OR p_expected_updated_at IS NULL OR p_expected_attempts IS NULL OR p_note_code IS NULL
     OR (p_ticket_ref IS NOT NULL AND p_ticket_ref !~ '^OPS-[0-9]{1,8}$') THEN
    RAISE EXCEPTION 'RESOLUTION_ARGS_INVALID' USING ERRCODE = '22023'; END IF;
  IF p_action = 'SETTLE' THEN
    IF p_resolution IS NULL OR p_external_ref IS NULL OR p_payee_verified IS NULL
       OR p_resolution NOT IN ('PAID_MANUALLY', 'SETTLED_VIA_CHARGEBACK', 'DISPUTE_WON_REFUND_ISSUED',
                               'UNKNOWN_ORDER_REFUNDED', 'UNKNOWN_ORDER_RETAINED') THEN
      RAISE EXCEPTION 'RESOLUTION_ARGS_INVALID' USING ERRCODE = '22023'; END IF;
  ELSIF p_resolution IS NOT NULL OR p_external_ref IS NOT NULL OR p_ticket_ref IS NOT NULL OR p_payee_verified IS NOT NULL
        OR p_note_code <> (CASE p_action WHEN 'CLAIM' THEN 'CLAIM_FOR_WIRE_EXECUTION' ELSE 'CLAIM_RELEASED_BY_OPERATOR' END) THEN   -- parenthesised: plpgsql ends an IF condition at the first THEN, including the CASE's
    RAISE EXCEPTION 'RESOLUTION_ARGS_INVALID' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_o FROM commerce.settlement_obligation s WHERE s.id = p_obligation_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'OBLIGATION_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  -- H1-GATE-A
  IF v_o.status = 'AWAITING_APPROVAL' THEN RAISE EXCEPTION 'OBLIGATION_AWAITING_APPROVAL' USING ERRCODE = '42501'; END IF;
  -- /H1-GATE-A
  IF v_o.updated_at <> p_expected_updated_at OR v_o.attempts <> p_expected_attempts THEN
    RAISE EXCEPTION 'STALE_SNAPSHOT' USING ERRCODE = '55000'; END IF;
  -- H1-GATE-B
  IF p_action = 'ABORT_CLAIM' THEN
    IF v_o.ops_resolution IS NULL THEN RAISE EXCEPTION 'NOT_CLAIMED' USING ERRCODE = '55000'; END IF;
    IF v_o.ops_resolution <> 'CLAIM_IN_PROGRESS' THEN RAISE EXCEPTION 'ALREADY_RESOLVED' USING ERRCODE = '55000'; END IF;
  ELSE
    IF p_action = 'CLAIM' AND v_o.ops_resolution = 'CLAIM_IN_PROGRESS' THEN RAISE EXCEPTION 'ALREADY_CLAIMED' USING ERRCODE = '55000'; END IF;
    IF p_action = 'SETTLE' AND v_o.ops_resolution IS NULL THEN RAISE EXCEPTION 'NOT_CLAIMED' USING ERRCODE = '55000'; END IF;
    IF v_o.ops_resolution IS NOT NULL AND v_o.ops_resolution <> 'CLAIM_IN_PROGRESS' THEN
      RAISE EXCEPTION 'ALREADY_RESOLVED' USING ERRCODE = '55000'; END IF;
    IF v_o.status <> 'MANUAL_PAYOUT_REQUIRED' THEN RAISE EXCEPTION 'NOT_MANUAL_PAYOUT_REQUIRED' USING ERRCODE = '55000'; END IF;
  END IF;
  -- /H1-GATE-B
  IF p_action = 'SETTLE' THEN                                    -- the deterministic half of domain/resolution.ts RULES (vendor facts stay in TS prepare)
    v_note := CASE p_resolution WHEN 'PAID_MANUALLY' THEN 'BANK_TRANSFER_CONFIRMED_BY_FINANCE'
                                WHEN 'SETTLED_VIA_CHARGEBACK' THEN 'CHARGEBACK_LOSS_ACCEPTED'
                                WHEN 'DISPUTE_WON_REFUND_ISSUED' THEN 'STRIPE_REFUND_CONFIRMED_ON_DASHBOARD'
                                ELSE 'DUPLICATE_OR_TEST_UNKNOWN_ORDER' END;
    v_prefix := CASE p_resolution WHEN 'PAID_MANUALLY' THEN '^(wise:|lhv:)' WHEN 'SETTLED_VIA_CHARGEBACK' THEN '^dp_'
                                  WHEN 'UNKNOWN_ORDER_RETAINED' THEN '^pi_' ELSE '^re_' END;
    IF p_note_code <> v_note THEN RAISE EXCEPTION 'NOTE_CODE_MISMATCH' USING ERRCODE = '55000'; END IF;
    IF p_external_ref !~ v_prefix THEN RAISE EXCEPTION 'EXTERNAL_REF_PREFIX_MISMATCH' USING ERRCODE = '55000'; END IF;
    IF p_resolution IN ('UNKNOWN_ORDER_REFUNDED', 'UNKNOWN_ORDER_RETAINED') THEN
      IF v_o.order_id IS NOT NULL THEN RAISE EXCEPTION 'RESOLUTION_REQUIRES_NO_ORDER' USING ERRCODE = '55000'; END IF;
    ELSIF v_o.order_id IS NULL THEN RAISE EXCEPTION 'RESOLUTION_REQUIRES_ORDER' USING ERRCODE = '55000';
    END IF;
    IF p_resolution = 'PAID_MANUALLY' AND v_o.kind NOT IN ('FULL_REFUND', 'PARTIAL_REFUND') THEN
      RAISE EXCEPTION 'RESOLUTION_KIND_MISMATCH' USING ERRCODE = '55000'; END IF;
    IF p_resolution = 'PAID_MANUALLY' AND p_payee_verified IS NOT TRUE THEN
      RAISE EXCEPTION 'PAYEE_NOT_VERIFIED' USING ERRCODE = '55000'; END IF;
  END IF;
  INSERT INTO commerce.settlement_resolution_audit
    (obligation_id, action, operator_id, resolution, external_ref, note_code, ticket_ref, payee_verified_same_as_payer)
  VALUES (p_obligation_id, p_action, p_admin_id::text, p_resolution, p_external_ref, p_note_code, p_ticket_ref, coalesce(p_payee_verified, false));
  IF p_action = 'CLAIM' THEN
    UPDATE commerce.settlement_obligation SET ops_resolution = 'CLAIM_IN_PROGRESS', updated_at = pg_catalog.now() WHERE id = p_obligation_id;
  ELSIF p_action = 'ABORT_CLAIM' THEN
    UPDATE commerce.settlement_obligation SET ops_resolution = NULL, updated_at = pg_catalog.now() WHERE id = p_obligation_id;
  ELSE
    UPDATE commerce.settlement_obligation
       SET status = 'SUCCEEDED', ops_resolution = p_resolution, consecutive_failures = 0, last_error = NULL, updated_at = pg_catalog.now()
     WHERE id = p_obligation_id;
  END IF;
END $_$;

DROP FUNCTION commerce.api_mint_promo(uuid, character, text, text, text, bigint, text);
CREATE FUNCTION commerce.api_mint_promo(p_admin_id uuid, p_challenge_sha character, p_code text, p_kind text, p_beneficiary_ref text, p_bounty_cents bigint) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE v_n integer;
BEGIN
  PERFORM ops.assert_step_up_in_tx(p_admin_id, p_challenge_sha, 'PROMO_MINT');
  IF p_kind IS NULL OR p_kind NOT IN ('IELTS_PARTNER', 'AMBASSADOR') THEN
    RAISE EXCEPTION 'PROMO_KIND_INVALID' USING ERRCODE = '22023'; END IF;
  INSERT INTO commerce.promo_code (code, kind, beneficiary_ref, partner_bounty_cents)
    VALUES (p_code, p_kind, p_beneficiary_ref, p_bounty_cents) ON CONFLICT (code) DO NOTHING;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN CASE WHEN v_n = 1 THEN 'MINTED' ELSE 'CODE_TAKEN' END;
END $$;
REVOKE ALL ON FUNCTION commerce.api_mint_promo(uuid, character, text, text, text, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commerce.api_mint_promo(uuid, character, text, text, text, bigint) TO ops_api;

CREATE OR REPLACE FUNCTION commerce.api_enqueue_mail(p_admin_id uuid, p_challenge_sha character, p_source_obligation_id uuid, p_template text) RETURNS TABLE(obligation_id uuid, inserted boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  PERFORM ops.assert_step_up_in_tx(p_admin_id, p_challenge_sha, 'OPS_MAIL_RESEND');
  RETURN QUERY SELECT m.obligation_id, m.inserted FROM commerce.ops_enqueue_mail(p_source_obligation_id, p_template) m;
END $$;

DROP FUNCTION ops.assert_step_up_bound(uuid, character, text, text);

CREATE OR REPLACE FUNCTION ops.consume_webauthn_challenge(p_challenge_sha character, p_purpose text, p_admin_id uuid, p_credential_id bytea, p_new_sign_count bigint, p_client_data_json bytea, p_authenticator_data bytea, p_signature bytea) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE v_c ops.admin_webauthn_challenge%ROWTYPE; v_role text; v_status text; v_cd jsonb; v_chal text; v_chal_sha text;
        v_flags integer; v_count bigint;
BEGIN
  IF p_challenge_sha IS NULL OR p_purpose IS NULL OR p_purpose NOT IN ('LOGIN', 'STEP_UP') OR p_admin_id IS NULL OR p_credential_id IS NULL
     OR p_new_sign_count IS NULL OR p_new_sign_count NOT BETWEEN 0 AND 4294967295
     OR p_client_data_json IS NULL OR pg_catalog.octet_length(p_client_data_json) NOT BETWEEN 32 AND 4096
     OR p_authenticator_data IS NULL OR pg_catalog.octet_length(p_authenticator_data) NOT BETWEEN 37 AND 1024
     OR p_signature IS NULL OR pg_catalog.octet_length(p_signature) NOT BETWEEN 8 AND 1024 THEN
    RAISE EXCEPTION 'WEBAUTHN_CONSUME_ARGS_INVALID' USING ERRCODE = '22023'; END IF;
  SELECT * INTO v_c FROM ops.admin_webauthn_challenge c
   WHERE c.challenge_sha256 = p_challenge_sha AND c.purpose = p_purpose FOR UPDATE;
  IF NOT FOUND OR v_c.consumed_at IS NOT NULL OR v_c.expires_at <= pg_catalog.now() THEN
    RAISE EXCEPTION 'CHALLENGE_NOT_LIVE' USING ERRCODE = '42501'; END IF;
  IF v_c.admin_user_id IS DISTINCT FROM p_admin_id AND NOT (p_purpose = 'LOGIN' AND v_c.admin_user_id IS NULL) THEN
    RAISE EXCEPTION 'CHALLENGE_ADMIN_MISMATCH' USING ERRCODE = '42501'; END IF;
  SELECT u.role, u.status INTO v_role, v_status
    FROM ops.admin_credential k JOIN ops.admin_user u ON u.id = k.admin_user_id
   WHERE k.credential_id = p_credential_id AND k.admin_user_id = p_admin_id AND k.revoked_at IS NULL;
  IF NOT FOUND OR v_status <> 'ACTIVE' THEN RAISE EXCEPTION 'CREDENTIAL_NOT_USABLE' USING ERRCODE = '42501'; END IF;
  IF p_purpose = 'STEP_UP' AND NOT ops.role_may(v_role, v_c.action_type) THEN
    RAISE EXCEPTION 'STEP_UP_CAPABILITY_NOT_GRANTED' USING ERRCODE = '42501'; END IF;
  BEGIN                                                          -- clientDataJSON must carry THIS challenge
    v_cd := pg_catalog.convert_from(p_client_data_json, 'UTF8')::jsonb;
    IF pg_catalog.jsonb_typeof(v_cd) = 'object' THEN v_chal := v_cd ->> 'challenge'; END IF;
    IF v_chal ~ '^[A-Za-z0-9_-]{16,128}$' THEN
      v_chal_sha := pg_catalog.encode(pg_catalog.sha256(pg_catalog.decode(pg_catalog.rpad(pg_catalog.translate(v_chal, '-_', '+/'),
                      ((pg_catalog.length(v_chal) + 3) / 4) * 4, '='), 'base64')), 'hex');
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'WEBAUTHN_CLIENT_DATA_INVALID' USING ERRCODE = '42501';
  END;
  IF v_chal_sha IS DISTINCT FROM p_challenge_sha::text OR (v_cd ->> 'type') IS DISTINCT FROM 'webauthn.get' THEN
    RAISE EXCEPTION 'WEBAUTHN_CHALLENGE_UNBOUND' USING ERRCODE = '42501'; END IF;
  v_flags := pg_catalog.get_byte(p_authenticator_data, 32);      -- authenticatorData: rpIdHash[0..31] flags[32] signCount[33..36] BE
  v_count := (pg_catalog.get_byte(p_authenticator_data, 33)::bigint << 24) | (pg_catalog.get_byte(p_authenticator_data, 34)::bigint << 16)
           | (pg_catalog.get_byte(p_authenticator_data, 35)::bigint << 8) | pg_catalog.get_byte(p_authenticator_data, 36)::bigint;
  IF (v_flags & 5) <> 5 OR v_count <> p_new_sign_count THEN     -- UP (0x01) and UV (0x04)
    RAISE EXCEPTION 'WEBAUTHN_AUTHENTICATOR_DATA_INVALID' USING ERRCODE = '42501'; END IF;
  PERFORM ops.fn_advance_credential_counter(p_credential_id, p_new_sign_count);   -- raises 42501 WEBAUTHN_COUNTER_REJECTED
  UPDATE ops.admin_webauthn_challenge SET consumed_at = pg_catalog.now() WHERE challenge_sha256 = p_challenge_sha;
  INSERT INTO ops.admin_webauthn_assertion (challenge_sha256, purpose, admin_user_id, action_type, payload_sha256, credential_id,
                                            asserted_sign_count, client_data_json, authenticator_data, signature)
  VALUES (p_challenge_sha, p_purpose, p_admin_id, v_c.action_type, v_c.payload_sha256, p_credential_id,
          p_new_sign_count, p_client_data_json, p_authenticator_data, p_signature);      -- 23505 = replay after purge
  RETURN v_role;
END $_$;

DROP TABLE ops.step_up_verification;
DROP TABLE ops.step_up_submission;
DROP FUNCTION ops.guard_step_up_submission();
DROP FUNCTION ops.assertion_sha256(bytea, bytea, bytea);
RESET ROLE;
