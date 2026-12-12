-- migrate:up
-- T6 M-C2a (architect M-C1 C1 section 3 + 4, M-B2 C2 section 4 + 6): the DB side of the ops-api step-up plane and the three carries that need DDL.
--   A. ops.assert_step_up_in_tx + the four api_* SECURITY DEFINER wrappers (option A: ops_api_server never holds ops_admin)
--   B. DROP of the interim refund CLI function
--   C. U-2 erasure vs drain race: tel.fn_lock_live_applicants + FOR KEY SHARE in the stitch function
--   D. TQ6 fb.fn_redact_comment
--   E. C-1 ops.sweep_watermark
--   F. C-2 vault.prior_degree_facts_v
--   G. k-threshold views (k5): the only objects a K5 / K5_NO_PII admin read may name
SET LOCAL ROLE migrator;

-- A. step-up assertion --------------------------------------------------------------------------------------------------------------
-- SECURITY INVOKER, granted to NOBODY: only the migrator-owned wrappers below (SECURITY DEFINER, so they run as the migrator) can call it.
-- `consumed_at = now()` proves the challenge was consumed IN THIS TRANSACTION (the pattern of guard_obligation_ops_resolution): a challenge
-- consumed by an earlier transaction, for another action, or by a suspended admin raises 42501.
CREATE FUNCTION ops.assert_step_up_in_tx(p_admin_id uuid, p_challenge_sha char(64), p_action text) RETURNS text
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_role text;
BEGIN
  SELECT u.role INTO v_role
    FROM ops.admin_webauthn_challenge c JOIN ops.admin_user u ON u.id = c.admin_user_id
   WHERE c.challenge_sha256 = p_challenge_sha AND c.admin_user_id = p_admin_id AND c.purpose = 'STEP_UP'
     AND c.action_type = p_action AND c.consumed_at = pg_catalog.now() AND u.status = 'ACTIVE';
  IF NOT FOUND THEN RAISE EXCEPTION 'STEP_UP_NOT_CONSUMED_IN_TX' USING ERRCODE = '42501'; END IF;
  RETURN v_role;
END $$;

CREATE FUNCTION identity.api_correct_applicant_profile(p_admin_id uuid, p_challenge_sha char(64), p_applicant_id uuid, p_dob date,
    p_citizenship char, p_residence char, p_minor_ack_at timestamptz, p_minor_copy_sha256 char) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM ops.assert_step_up_in_tx(p_admin_id, p_challenge_sha, 'PROFILE_CORRECTION');
  PERFORM identity.ops_correct_applicant_profile(p_applicant_id, p_dob, p_citizenship, p_residence, p_minor_ack_at, p_minor_copy_sha256);
END $$;

CREATE FUNCTION compliance.api_redact_order_pii(p_admin_id uuid, p_challenge_sha char(64), p_order_id uuid, p_reason text) RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM ops.assert_step_up_in_tx(p_admin_id, p_challenge_sha, 'ORDER_PII_REDACT');
  RETURN compliance.redact_order_pii(p_order_id, p_reason);
END $$;

CREATE FUNCTION commerce.api_enqueue_mail(p_admin_id uuid, p_challenge_sha char(64), p_source_obligation_id uuid, p_template text)
  RETURNS TABLE (obligation_id uuid, inserted boolean)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM ops.assert_step_up_in_tx(p_admin_id, p_challenge_sha, 'OPS_MAIL_RESEND');
  RETURN QUERY SELECT m.obligation_id, m.inserted FROM commerce.ops_enqueue_mail(p_source_obligation_id, p_template) m;
END $$;

-- The audited manual resolution of a settlement obligation (ops:resolve-obligation's three actions). It writes the audit row and moves
-- ONLY ops_resolution / status: never released_at, never status = 'PENDING', and an obligation that awaits a refund approval is refused up
-- front (inside the definer current_user = migrator would pass the refund-release branch of guard_refund_obligation; B-11 still holds).
-- The applicant / order locks, the CAS on the snapshot, the credit release and the timer stay in the caller's transaction.
CREATE FUNCTION commerce.api_resolve_obligation(p_admin_id uuid, p_challenge_sha char(64), p_obligation_id uuid, p_action text,
    p_resolution text, p_external_ref text, p_note_code text, p_ticket_ref text, p_payee_verified boolean) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_status text;
BEGIN
  PERFORM ops.assert_step_up_in_tx(p_admin_id, p_challenge_sha, 'SETTLEMENT_RESOLVE');
  IF p_action IS NULL OR p_action NOT IN ('CLAIM', 'ABORT_CLAIM', 'SETTLE') THEN
    RAISE EXCEPTION 'RESOLUTION_ACTION_INVALID' USING ERRCODE = '22023'; END IF;
  SELECT s.status INTO v_status FROM commerce.settlement_obligation s WHERE s.id = p_obligation_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'OBLIGATION_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  IF v_status = 'AWAITING_APPROVAL' THEN RAISE EXCEPTION 'OBLIGATION_AWAITING_APPROVAL' USING ERRCODE = '42501'; END IF;
  INSERT INTO commerce.settlement_resolution_audit
    (obligation_id, action, operator_id, resolution, external_ref, note_code, ticket_ref, payee_verified_same_as_payer)
  VALUES (p_obligation_id, p_action, p_admin_id::text,
          CASE WHEN p_action = 'SETTLE' THEN p_resolution END, CASE WHEN p_action = 'SETTLE' THEN p_external_ref END,
          p_note_code, CASE WHEN p_action = 'SETTLE' THEN p_ticket_ref END,
          CASE WHEN p_action = 'SETTLE' THEN coalesce(p_payee_verified, false) ELSE false END);
  IF p_action = 'CLAIM' THEN
    UPDATE commerce.settlement_obligation SET ops_resolution = 'CLAIM_IN_PROGRESS', updated_at = pg_catalog.now() WHERE id = p_obligation_id;
  ELSIF p_action = 'ABORT_CLAIM' THEN
    UPDATE commerce.settlement_obligation SET ops_resolution = NULL, updated_at = pg_catalog.now() WHERE id = p_obligation_id;
  ELSE
    UPDATE commerce.settlement_obligation
       SET status = 'SUCCEEDED', ops_resolution = p_resolution, consecutive_failures = 0, last_error = NULL, updated_at = pg_catalog.now()
     WHERE id = p_obligation_id;
  END IF;
END $$;

REVOKE ALL ON FUNCTION ops.assert_step_up_in_tx(uuid, char, text),
  identity.api_correct_applicant_profile(uuid, char, uuid, date, char, char, timestamptz, char),
  compliance.api_redact_order_pii(uuid, char, uuid, text),
  commerce.api_enqueue_mail(uuid, char, uuid, text),
  commerce.api_resolve_obligation(uuid, char, uuid, text, text, text, text, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  identity.api_correct_applicant_profile(uuid, char, uuid, date, char, char, timestamptz, char),
  compliance.api_redact_order_pii(uuid, char, uuid, text),
  commerce.api_enqueue_mail(uuid, char, uuid, text),
  commerce.api_resolve_obligation(uuid, char, uuid, text, text, text, text, text, boolean) TO ops_api;

-- B. the interim ops CLI approval is gone: every refund approval is a step-up approval through the ops-api runner (TC-21 residual 3) -----
DROP FUNCTION commerce.approve_refund_request_cli(uuid, text, text);

-- C. U-2 (architect M-B2 C2 section 4): the drain locks the applicants it writes about before it writes -----------------------------------
-- FOR KEY SHARE needs the UPDATE privilege telemetry_writer must not hold, hence a definer. Lock order: identity.applicant (ascending) ->
-- tel.analytics_session -> tel.user_behavior_event, the order of the erasure (0017).
CREATE FUNCTION tel.fn_lock_live_applicants(p_ids uuid[]) RETURNS SETOF uuid
  LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT a.id FROM identity.applicant a WHERE a.id = ANY (p_ids) ORDER BY a.id FOR KEY SHARE OF a $$;
REVOKE ALL ON FUNCTION tel.fn_lock_live_applicants(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tel.fn_lock_live_applicants(uuid[]) TO telemetry_writer;

CREATE OR REPLACE FUNCTION tel.fn_stitch_session_applicant(p_session_id uuid, p_applicant_id uuid) RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, tel, identity, pg_temp AS $$
DECLARE v_n integer;
BEGIN
  PERFORM 1 FROM identity.applicant WHERE id = p_applicant_id AND NOT analytics_opt_out FOR KEY SHARE;
  IF NOT FOUND THEN RETURN 0; END IF;
  UPDATE tel.analytics_session SET applicant_id = p_applicant_id
   WHERE session_id = p_session_id AND applicant_id IS NULL AND started_at >= now() - INTERVAL '30 days';
  GET DIAGNOSTICS v_n = ROW_COUNT;
  UPDATE tel.user_behavior_event SET applicant_id = p_applicant_id
   WHERE session_id = p_session_id AND applicant_id IS NULL AND occurred_at >= now() - INTERVAL '30 days';
  RETURN v_n;
END $$;

-- D. TQ6: moderation of a feedback comment. Sets ONLY the constant '[REMOVED]'; the step-up is asserted in the transaction; the audit row is the
-- runner's (one audit path). p_reason is validated here too: the audit row is never written for a no-op.
CREATE FUNCTION fb.fn_redact_comment(p_event_id uuid, p_admin_id uuid, p_challenge_sha char(64), p_reason text) RETURNS boolean
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM ops.assert_step_up_in_tx(p_admin_id, p_challenge_sha, 'FEEDBACK_COMMENT_REDACT');
  IF p_reason IS NULL OR pg_catalog.char_length(pg_catalog.btrim(p_reason)) < 3 THEN
    RAISE EXCEPTION 'REDACTION_REASON_TOO_SHORT' USING ERRCODE = '22023'; END IF;
  UPDATE fb.ai_feedback_event SET comment_redacted = '[REMOVED]'
   WHERE id = p_event_id AND comment_redacted IS NOT NULL AND comment_redacted <> '[REMOVED]';
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION fb.fn_redact_comment(uuid, uuid, char, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fb.fn_redact_comment(uuid, uuid, char, text) TO ops_api;

-- E. C-1: the watermark of the watermark-gated sweeps (retention recompute first) ---------------------------------------------------------
CREATE TABLE ops.sweep_watermark (
  sweep_key       text        NOT NULL PRIMARY KEY CHECK (sweep_key ~ '^[a-z][a-z0-9_:-]{2,63}$'),
  watermark_at    timestamptz NOT NULL,
  last_success_at timestamptz NOT NULL,
  last_run_id     uuid        NOT NULL
);
GRANT SELECT, INSERT, UPDATE ON ops.sweep_watermark TO app_core;

-- F. C-2: the facts the checklist reads about a validated prior-degree diploma, owned by the vault ---------------------------------------
-- apps no longer reads vault.document.report_json itself: the vault says what the document says.
CREATE VIEW vault.prior_degree_facts_v WITH (security_barrier = true) AS
  SELECT d.id AS document_id, d.applicant_id, d.document_type, d.report_json ->> 'instruction_language' AS instruction_language
    FROM vault.document d
   WHERE d.validation_status = 'VALIDATED' AND d.report_json ->> 'doc_class' = 'DIPLOMA';
GRANT SELECT ON vault.prior_degree_facts_v TO app_core;

-- G. k-threshold views: a row with fewer than 5 contributing actors reports `suppressed` and NULL measures (the rule lives HERE, in reviewed SQL) --
CREATE VIEW tel.v_funnel_step_daily_k5 WITH (security_barrier = true) AS
  SELECT day, step_key, (distinct_actors < 5) AS suppressed,
         CASE WHEN distinct_actors < 5 THEN NULL ELSE distinct_actors END AS distinct_actors,
         CASE WHEN distinct_actors < 5 THEN NULL ELSE events END AS events
    FROM tel.mv_funnel_step_daily;
CREATE VIEW tel.v_dual_buyer_live_k5 WITH (security_barrier = true) AS
  SELECT day, paid_by_role, (paid_orders < 5) AS suppressed,
         CASE WHEN paid_orders < 5 THEN NULL ELSE paid_orders END AS paid_orders,
         CASE WHEN paid_orders < 5 THEN NULL ELSE gross_eur_cents END AS gross_eur_cents
    FROM tel.mv_dual_buyer_live;
CREATE VIEW tel.v_hook_to_revenue_k5 WITH (security_barrier = true) AS
  SELECT week, utm_source, utm_campaign, (buyers < 5) AS suppressed,
         CASE WHEN buyers < 5 THEN NULL ELSE buyers END AS buyers,
         CASE WHEN buyers < 5 THEN NULL ELSE paid_orders END AS paid_orders,
         CASE WHEN buyers < 5 THEN NULL ELSE gross_eur_cents END AS gross_eur_cents
    FROM tel.mv_hook_to_revenue;
CREATE VIEW tel.v_weekly_cohorts_k5 WITH (security_barrier = true) AS
  SELECT cohort_week, week_offset, (active_applicants < 5) AS suppressed,
         CASE WHEN active_applicants < 5 THEN NULL ELSE active_applicants END AS active_applicants
    FROM tel.mv_weekly_cohorts;
CREATE VIEW fb.v_feedback_daily_k5 WITH (security_barrier = true) AS
  SELECT day_utc, subject_type, surface_code, (respondents < 5) AS suppressed,
         CASE WHEN respondents < 5 THEN NULL ELSE respondents END AS respondents,
         CASE WHEN respondents < 5 THEN NULL ELSE up_count END AS up_count,
         CASE WHEN respondents < 5 THEN NULL ELSE down_count END AS down_count,
         CASE WHEN respondents < 5 THEN NULL ELSE neutral_count END AS neutral_count
    FROM (SELECT ((e.created_at AT TIME ZONE 'UTC'))::date AS day_utc, e.subject_type, e.surface_code,
                 (count(DISTINCT e.applicant_id))::integer AS respondents,
                 (count(*) FILTER (WHERE e.sentiment = 'UP'))::integer AS up_count,
                 (count(*) FILTER (WHERE e.sentiment = 'DOWN'))::integer AS down_count,
                 (count(*) FILTER (WHERE e.sentiment = 'NEUTRAL'))::integer AS neutral_count
            FROM fb.ai_feedback_event e GROUP BY 1, 2, 3) g;
GRANT SELECT ON tel.v_funnel_step_daily_k5, tel.v_dual_buyer_live_k5, tel.v_hook_to_revenue_k5, tel.v_weekly_cohorts_k5,
  fb.v_feedback_daily_k5 TO ops_api;
RESET ROLE;

-- migrate:down
SET LOCAL ROLE migrator;
DROP VIEW fb.v_feedback_daily_k5, tel.v_weekly_cohorts_k5, tel.v_hook_to_revenue_k5, tel.v_dual_buyer_live_k5, tel.v_funnel_step_daily_k5;
DROP VIEW vault.prior_degree_facts_v;
DROP TABLE ops.sweep_watermark;
DROP FUNCTION fb.fn_redact_comment(uuid, uuid, char, text);
CREATE OR REPLACE FUNCTION tel.fn_stitch_session_applicant(p_session_id uuid, p_applicant_id uuid) RETURNS integer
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
DROP FUNCTION tel.fn_lock_live_applicants(uuid[]);
-- the interim ops CLI approval (0018), restored as it was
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
REVOKE ALL ON FUNCTION commerce.approve_refund_request_cli(uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commerce.approve_refund_request_cli(uuid,text,text) TO ops_admin;
DROP FUNCTION commerce.api_resolve_obligation(uuid, char, uuid, text, text, text, text, text, boolean);
DROP FUNCTION commerce.api_enqueue_mail(uuid, char, uuid, text);
DROP FUNCTION compliance.api_redact_order_pii(uuid, char, uuid, text);
DROP FUNCTION identity.api_correct_applicant_profile(uuid, char, uuid, date, char, char, timestamptz, char);
DROP FUNCTION ops.assert_step_up_in_tx(uuid, char, text);
RESET ROLE;
