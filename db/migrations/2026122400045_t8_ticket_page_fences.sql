-- migrate:up
-- T8, before P15 (ARCHITECT-0045-RULING and its ADDENDUM). 0001-0044 are FROZEN; this only adds. A page about a problem is cancelled only by a party it is not about: the ops-api login could claim or close a
-- P0 before the 60 s sweep paged it, or hold its dedupe key with a P2 of its own. Every refusal is 42501; a session that is not the ops-api's is never judged.
--   1  ops.discrepancy_ticket: who raised it, and when the ops-api moved it unpaged. The login may write neither.
--   2  uq_ops_ticket_open_dedupe, ops.raise_ticket, ops.raise_ticket_once: a ticket of the ops-api and one of the core share no key and no lock; ops.ticket_mark_alerted waits 1 s at most;
--      ops.alert_throttle_bucket has a page budget for the tickets of the ops-api.
--   3  ops.guard_ticket_ops_update: moving a ticket whose page is owed leaves the page owed (kysely-ticket-alert-store.ts reads the stamp).
--   5  ops.guard_webauthn_challenge_delete: only what the purge deletes (4 is the predicate, in code).
--   6  compliance.guard_attestation_ops_insert: one row per submission, its keys and nothing else.
--   7  apps.guard_application_ops: a check-in at most 8 days ahead.
-- Deploy 0045 before the new core (its query names the columns); on a rollback, the core and the ops-api together first, then this.
SET LOCAL ROLE migrator;

-- 1. ---------------------------------------------------------------------------------------------------------------------------
ALTER TABLE ops.discrepancy_ticket ADD COLUMN raised_by_ops boolean NOT NULL DEFAULT false;
ALTER TABLE ops.discrepancy_ticket ADD COLUMN ops_moved_unpaged_at timestamptz;

-- 2. ---------------------------------------------------------------------------------------------------------------------------
-- One open ticket per key AND origin: whatever the ops-api does with its own ticket, a raise of the core inserts another row and waits for nobody.
DROP INDEX ops.uq_ops_ticket_open_dedupe;
CREATE UNIQUE INDEX uq_ops_ticket_open_dedupe ON ops.discrepancy_ticket (dedupe_key, raised_by_ops) WHERE status IN ('OPEN','IN_PROGRESS');

CREATE OR REPLACE FUNCTION ops.raise_ticket(p_id uuid, p_priority text, p_category text, p_dedupe_key text, p_applicant_id uuid, p_application_id uuid, p_wiki_node_id text, p_official_deadline_at timestamp with time zone, p_summary jsonb, p_auto_resolvable boolean) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'ops', 'pg_temp'
    SET lock_timeout TO '1s'
    AS $$
DECLARE v_id uuid; v_ops boolean := ops.session_is_ops_api();
BEGIN
  BEGIN
    INSERT INTO ops.discrepancy_ticket AS t (id, priority, category, dedupe_key, applicant_id, application_id, wiki_node_id,
                                             official_deadline_at, summary_struct, auto_resolvable, raised_by_ops)
    VALUES (p_id, p_priority, p_category, p_dedupe_key, p_applicant_id, p_application_id, p_wiki_node_id,
            p_official_deadline_at, p_summary, coalesce(p_auto_resolvable, false), v_ops)
    ON CONFLICT (dedupe_key, raised_by_ops) WHERE status IN ('OPEN','IN_PROGRESS')
    DO UPDATE SET tg_digest_roll_count = t.tg_digest_roll_count + 1, updated_at = now()
    RETURNING t.id INTO v_id;
    RETURN v_id;
  EXCEPTION WHEN lock_not_available THEN
    -- somebody holds the open ticket of this origin (the ops-api may, by claiming or closing it): it exists, so its page is owed or sent, and only the counter is lost
    SELECT t.id INTO v_id FROM ops.discrepancy_ticket t
     WHERE t.dedupe_key = p_dedupe_key AND t.raised_by_ops = v_ops AND t.status IN ('OPEN','IN_PROGRESS');
    IF v_id IS NOT NULL THEN RETURN v_id; END IF;
  END;
  -- no such ticket is visible, so one of the same origin is being raised by a transaction that has not ended: that one is worth the wait
  PERFORM set_config('lock_timeout', '10s', true);
  INSERT INTO ops.discrepancy_ticket AS t (id, priority, category, dedupe_key, applicant_id, application_id, wiki_node_id,
                                           official_deadline_at, summary_struct, auto_resolvable, raised_by_ops)
  VALUES (p_id, p_priority, p_category, p_dedupe_key, p_applicant_id, p_application_id, p_wiki_node_id,
          p_official_deadline_at, p_summary, coalesce(p_auto_resolvable, false), v_ops)
  ON CONFLICT (dedupe_key, raised_by_ops) WHERE status IN ('OPEN','IN_PROGRESS')
  DO UPDATE SET tg_digest_roll_count = t.tg_digest_roll_count + 1, updated_at = now()
  RETURNING t.id INTO v_id;
  RETURN v_id;
END $$;

CREATE OR REPLACE FUNCTION ops.raise_ticket_once(p_id uuid, p_priority text, p_category text, p_dedupe_key text, p_summary jsonb) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  -- no lock on the key: anybody could hold it. Two raises at the same moment meet on the unique index.
  IF EXISTS (SELECT 1 FROM ops.discrepancy_ticket t WHERE t.dedupe_key = p_dedupe_key AND NOT t.raised_by_ops) THEN RETURN NULL; END IF;
  RETURN ops.raise_ticket(p_id, p_priority, p_category, p_dedupe_key, NULL, NULL, NULL, NULL, p_summary, false);
END $$;

-- the stamp of the dispatcher waits for a ticket the ops-api holds, but not the 10 s of its statement timeout
ALTER FUNCTION ops.ticket_mark_alerted(uuid[]) SET lock_timeout TO '1s';

-- the page budget of the tickets the ops-api raises is not the one of the core (kysely-alert-throttle.ts)
ALTER TABLE ops.alert_throttle_bucket DROP CONSTRAINT chk_throttle_scope_key;
ALTER TABLE ops.alert_throttle_bucket ADD CONSTRAINT chk_throttle_scope_key CHECK (
  (scope = 'GLOBAL_NON_P0' AND scope_key IN ('*', 'ops')) OR (scope = 'APPLICANT' AND scope_key ~ '^[0-9a-f-]{36}$'));

-- 3. ---------------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ops.guard_ticket_ops_update() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF NOT ops.session_is_ops_api() THEN RETURN NEW; END IF;
  IF (NEW.status, NEW.assignee_admin_id, NEW.resolution_note, NEW.resolved_by_admin_id, NEW.resolved_at)
     IS NOT DISTINCT FROM (OLD.status, OLD.assignee_admin_id, OLD.resolution_note, OLD.resolved_by_admin_id, OLD.resolved_at) THEN RETURN NEW; END IF;    -- another raise of the same ticket
  IF (OLD.status = 'OPEN' AND NEW.status = 'IN_PROGRESS'
      AND (NEW.resolution_note, NEW.resolved_by_admin_id, NEW.resolved_at) IS NOT DISTINCT FROM (OLD.resolution_note, OLD.resolved_by_admin_id, OLD.resolved_at)
      AND EXISTS (SELECT 1 FROM ops.admin_user u WHERE u.id = NEW.assignee_admin_id AND u.status = 'ACTIVE'))
     OR (OLD.status IN ('OPEN', 'IN_PROGRESS') AND NEW.status IN ('RESOLVED', 'DISMISSED') AND NEW.resolved_at = now() AND NEW.resolution_note IS NOT NULL
         AND NEW.assignee_admin_id IS NOT DISTINCT FROM OLD.assignee_admin_id
         AND (EXISTS (SELECT 1 FROM ops.admin_user u WHERE u.id = NEW.resolved_by_admin_id AND u.status = 'ACTIVE')
              OR (NEW.resolved_by_admin_id IS NULL AND OLD.auto_resolvable AND NEW.status = 'RESOLVED'))) THEN    -- the last is ops.ticket_auto_resolve
    -- its own tickets are not stamped: closing one hides nothing that not raising it would not
    IF NOT OLD.raised_by_ops AND OLD.priority IN ('P0', 'P1') AND OLD.tg_alert_sent_at IS NULL AND OLD.status = 'OPEN' THEN NEW.ops_moved_unpaged_at := now(); END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'TICKET_TRANSITION_FORBIDDEN' USING ERRCODE = '42501';
END $$;

-- 5. ---------------------------------------------------------------------------------------------------------------------------
-- The predicate is the one of KyselyAdminStore.purgeStaleChallenges.
CREATE FUNCTION ops.guard_webauthn_challenge_delete() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF NOT ops.session_is_ops_api() THEN RETURN OLD; END IF;
  IF (OLD.consumed_at IS NULL AND OLD.expires_at < now() - interval '1 hour') OR OLD.consumed_at < now() - interval '30 days' THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'CHALLENGE_DELETE_FORBIDDEN' USING ERRCODE = '42501';
END $$;
REVOKE ALL ON FUNCTION ops.guard_webauthn_challenge_delete() FROM PUBLIC;
CREATE TRIGGER trg_webauthn_challenge_delete_guard BEFORE DELETE ON ops.admin_webauthn_challenge FOR EACH ROW EXECUTE FUNCTION ops.guard_webauthn_challenge_delete();

-- 6. ---------------------------------------------------------------------------------------------------------------------------
-- One row per submission, not per application: the rows can never be deleted, and nothing here says an application is submitted only once.
CREATE OR REPLACE FUNCTION compliance.guard_attestation_ops_insert() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE v_item jsonb; v_keys CONSTANT text[] := ARRAY['application_id', 'confirmation_copy_key', 'confirmation_text_sha256', 'external_application_ref_digest', 'snapshot_digest'];
BEGIN
  IF NOT ops.session_is_ops_api() THEN RETURN NEW; END IF;
  IF NEW.kind IS DISTINCT FROM 'STAGE6_SUBMITTED' THEN RAISE EXCEPTION 'ATTESTATION_KIND_FORBIDDEN' USING ERRCODE = '42501'; END IF;
  IF (CASE WHEN jsonb_typeof(NEW.items_json) = 'array' THEN jsonb_array_length(NEW.items_json) = 1 END) THEN v_item := NEW.items_json -> 0; END IF;
  IF (CASE WHEN jsonb_typeof(v_item) = 'object' THEN v_item ?& v_keys AND v_item - v_keys = '{}' END)
     AND NEW.cardholder_email IS NULL AND NEW.guardian_name IS NULL AND NEW.guardian_email IS NULL AND NEW.vos_55_email_delivered_at IS NULL
     AND NEW.redacted_at IS NULL AND NEW.redaction_reason IS NULL
     AND EXISTS (SELECT 1 FROM apps.application a
                  WHERE a.id::text = v_item ->> 'application_id' AND a.order_id = NEW.order_id
                    AND a.status = 'SUBMITTED' AND a.updated_at = now() AND a.submitted_at = NEW.signed_at_utc)
     AND NOT EXISTS (SELECT 1 FROM compliance.checkout_attestation_log l
                      WHERE l.order_id = NEW.order_id AND l.kind = 'STAGE6_SUBMITTED' AND l.signed_at_utc = NEW.signed_at_utc
                        AND l.items_json -> 0 ->> 'application_id' = v_item ->> 'application_id') THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'ATTESTATION_ROW_FORBIDDEN' USING ERRCODE = '42501';
END $$;

-- 7. ---------------------------------------------------------------------------------------------------------------------------
-- The body of 0044; the check-in has an upper bound (the honest one is PORTAL_CHECK_MS after the submission).
CREATE OR REPLACE FUNCTION apps.guard_application_ops() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE v_changed text[]; v_open boolean;
BEGIN
  IF NOT ops.session_is_ops_api() THEN RETURN NEW; END IF;
  -- a SUBMITTED row is not even touched: updated_at = now() on it is what 4 reads as "submitted by this transaction"
  IF OLD.status = 'SUBMITTED' AND NEW.updated_at IS DISTINCT FROM OLD.updated_at THEN
    RAISE EXCEPTION 'APPLICATION_TRANSITION_FORBIDDEN' USING ERRCODE = '42501'; END IF;
  v_changed := ARRAY(SELECT f FROM unnest(ARRAY['status', 'submitted_at', 'swap_locked_at', 'external_application_ref', 'receipt_document_id', 'eligibility_verdict', 'blueprint_attempt',
                                                'resolve_requested_at', 'next_portal_reminder_at']) f WHERE to_jsonb(NEW) -> f IS DISTINCT FROM to_jsonb(OLD) -> f);
  IF v_changed = '{}' THEN RETURN NEW; END IF;    -- a row lock, updated_at, the snapshot of a corrected minor
  -- countOpenMandatoryIn (checklist-store.ts)
  v_open := EXISTS (SELECT 1 FROM apps.checklist_item i
                     WHERE i.application_id = NEW.id AND i.is_mandatory AND i.phase = 'SUBMISSION' AND i.status NOT IN ('VALIDATED', 'WAIVED'));
  -- the readiness follows the checklist (syncReadinessIn)
  IF v_changed <@ ARRAY['status']
     AND ((OLD.status = 'COLLECTING_DOCS' AND NEW.status = 'READY_TO_SUBMIT' AND NOT v_open)
          OR (OLD.status = 'READY_TO_SUBMIT' AND NEW.status = 'COLLECTING_DOCS' AND v_open AND OLD.swap_locked_at IS NULL)) THEN RETURN NEW; END IF;
  -- an operator records the submission of a student who generated the pack
  IF v_changed <@ ARRAY['status', 'submitted_at', 'external_application_ref', 'receipt_document_id']
     AND OLD.status IN ('READY_TO_SUBMIT', 'COLLECTING_DOCS') AND NEW.status = 'SUBMITTED' AND OLD.swap_locked_at IS NOT NULL AND OLD.submitted_at IS NULL
     AND NEW.submitted_at BETWEEN now() - interval '10 minutes' AND now() + interval '10 minutes'    -- the application's clock
     AND NEW.receipt_document_id IS NULL AND NOT v_open THEN RETURN NEW; END IF;
  -- its portal check-in
  IF v_changed <@ ARRAY['next_portal_reminder_at'] AND NEW.status = 'SUBMITTED' AND NEW.next_portal_reminder_at > now() AND NEW.next_portal_reminder_at <= now() + interval '8 days' THEN RETURN NEW; END IF;
  -- an application the pipeline could not resolve is closed
  IF v_changed <@ ARRAY['status', 'eligibility_verdict'] AND OLD.status = 'OPS_REVIEW_REQ' AND NEW.status = 'CANCELLED_INELIGIBLE' AND NEW.eligibility_verdict = 'INELIGIBLE' THEN RETURN NEW; END IF;
  -- or resolved again, once its run is dead (RE_RESOLVE_STUCK_AFTER_MS, re-resolve.ts)
  IF v_changed <@ ARRAY['status', 'blueprint_attempt', 'resolve_requested_at'] AND NEW.status = 'PAID_RESOLVING_REQ'
     AND NEW.blueprint_attempt = OLD.blueprint_attempt + 1 AND NEW.resolve_requested_at = now()
     AND (OLD.status = 'OPS_REVIEW_REQ'
          OR (OLD.status = 'PAID_RESOLVING_REQ' AND coalesce(OLD.resolve_requested_at, OLD.created_at) <= now() - interval '40 minutes')) THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'APPLICATION_TRANSITION_FORBIDDEN' USING ERRCODE = '42501';
END $$;

RESET ROLE;

-- migrate:down
SET LOCAL ROLE migrator;

-- a page owed for a ticket the ops-api moved is a fact of the column dropped below: the older code never sends it
DO $owed$
DECLARE v_owed bigint;
BEGIN
  SELECT count(*) INTO v_owed FROM ops.discrepancy_ticket t
   WHERE t.tg_alert_sent_at IS NULL AND t.priority IN ('P0', 'P1') AND t.status <> 'OPEN' AND t.ops_moved_unpaged_at > now() - interval '24 hours';
  RAISE WARNING 'SECURITY_DOWNGRADE: 0045 down drops % owed pages', v_owed;
END $owed$;

ALTER TABLE ops.alert_throttle_bucket DROP CONSTRAINT chk_throttle_scope_key;
DELETE FROM ops.alert_throttle_bucket WHERE scope_key = 'ops';
ALTER TABLE ops.alert_throttle_bucket ADD CONSTRAINT chk_throttle_scope_key CHECK ((scope = 'GLOBAL_NON_P0' AND scope_key = '*')
    OR (scope = 'APPLICANT' AND scope_key ~ '^[0-9a-f-]{36}$'));

ALTER FUNCTION ops.ticket_mark_alerted(uuid[]) RESET lock_timeout;

-- one open ticket per key again: where both origins have one, the core's stays
UPDATE ops.discrepancy_ticket t SET status = 'DISMISSED', resolution_note = 'DOWN_0045_TWIN', resolved_at = now(), updated_at = now()
 WHERE t.raised_by_ops AND t.status IN ('OPEN','IN_PROGRESS')
   AND EXISTS (SELECT 1 FROM ops.discrepancy_ticket c WHERE c.dedupe_key = t.dedupe_key AND NOT c.raised_by_ops AND c.status IN ('OPEN','IN_PROGRESS'));
DROP INDEX ops.uq_ops_ticket_open_dedupe;
CREATE UNIQUE INDEX uq_ops_ticket_open_dedupe ON ops.discrepancy_ticket (dedupe_key) WHERE status IN ('OPEN','IN_PROGRESS');

CREATE OR REPLACE FUNCTION apps.guard_application_ops() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE v_changed text[]; v_open boolean;
BEGIN
  IF NOT ops.session_is_ops_api() THEN RETURN NEW; END IF;
  -- a SUBMITTED row is not even touched: updated_at = now() on it is what 4 reads as "submitted by this transaction"
  IF OLD.status = 'SUBMITTED' AND NEW.updated_at IS DISTINCT FROM OLD.updated_at THEN
    RAISE EXCEPTION 'APPLICATION_TRANSITION_FORBIDDEN' USING ERRCODE = '42501'; END IF;
  v_changed := ARRAY(SELECT f FROM unnest(ARRAY['status', 'submitted_at', 'swap_locked_at', 'external_application_ref', 'receipt_document_id', 'eligibility_verdict', 'blueprint_attempt',
                                                'resolve_requested_at', 'next_portal_reminder_at']) f WHERE to_jsonb(NEW) -> f IS DISTINCT FROM to_jsonb(OLD) -> f);
  IF v_changed = '{}' THEN RETURN NEW; END IF;    -- a row lock, updated_at, the snapshot of a corrected minor
  -- countOpenMandatoryIn (checklist-store.ts)
  v_open := EXISTS (SELECT 1 FROM apps.checklist_item i
                     WHERE i.application_id = NEW.id AND i.is_mandatory AND i.phase = 'SUBMISSION' AND i.status NOT IN ('VALIDATED', 'WAIVED'));
  -- the readiness follows the checklist (syncReadinessIn)
  IF v_changed <@ ARRAY['status']
     AND ((OLD.status = 'COLLECTING_DOCS' AND NEW.status = 'READY_TO_SUBMIT' AND NOT v_open)
          OR (OLD.status = 'READY_TO_SUBMIT' AND NEW.status = 'COLLECTING_DOCS' AND v_open AND OLD.swap_locked_at IS NULL)) THEN RETURN NEW; END IF;
  -- an operator records the submission of a student who generated the pack
  IF v_changed <@ ARRAY['status', 'submitted_at', 'external_application_ref', 'receipt_document_id']
     AND OLD.status IN ('READY_TO_SUBMIT', 'COLLECTING_DOCS') AND NEW.status = 'SUBMITTED' AND OLD.swap_locked_at IS NOT NULL AND OLD.submitted_at IS NULL
     AND NEW.submitted_at BETWEEN now() - interval '10 minutes' AND now() + interval '10 minutes'    -- the application's clock
     AND NEW.receipt_document_id IS NULL AND NOT v_open THEN RETURN NEW; END IF;
  -- its portal check-in
  IF v_changed <@ ARRAY['next_portal_reminder_at'] AND NEW.status = 'SUBMITTED' AND NEW.next_portal_reminder_at > now() THEN RETURN NEW; END IF;
  -- an application the pipeline could not resolve is closed
  IF v_changed <@ ARRAY['status', 'eligibility_verdict'] AND OLD.status = 'OPS_REVIEW_REQ' AND NEW.status = 'CANCELLED_INELIGIBLE' AND NEW.eligibility_verdict = 'INELIGIBLE' THEN RETURN NEW; END IF;
  -- or resolved again, once its run is dead (RE_RESOLVE_STUCK_AFTER_MS, re-resolve.ts)
  IF v_changed <@ ARRAY['status', 'blueprint_attempt', 'resolve_requested_at'] AND NEW.status = 'PAID_RESOLVING_REQ'
     AND NEW.blueprint_attempt = OLD.blueprint_attempt + 1 AND NEW.resolve_requested_at = now()
     AND (OLD.status = 'OPS_REVIEW_REQ'
          OR (OLD.status = 'PAID_RESOLVING_REQ' AND coalesce(OLD.resolve_requested_at, OLD.created_at) <= now() - interval '40 minutes')) THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'APPLICATION_TRANSITION_FORBIDDEN' USING ERRCODE = '42501';
END $$;

CREATE OR REPLACE FUNCTION compliance.guard_attestation_ops_insert() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF NOT ops.session_is_ops_api() THEN RETURN NEW; END IF;
  IF NEW.kind IS DISTINCT FROM 'STAGE6_SUBMITTED' THEN RAISE EXCEPTION 'ATTESTATION_KIND_FORBIDDEN' USING ERRCODE = '42501'; END IF;
  IF (CASE WHEN jsonb_typeof(NEW.items_json) = 'array' THEN jsonb_array_length(NEW.items_json) = 1 END)
     AND NEW.cardholder_email IS NULL AND NEW.guardian_name IS NULL AND NEW.guardian_email IS NULL AND NEW.vos_55_email_delivered_at IS NULL
     AND EXISTS (SELECT 1 FROM apps.application a
                  WHERE a.id::text = NEW.items_json -> 0 ->> 'application_id' AND a.order_id = NEW.order_id
                    AND a.status = 'SUBMITTED' AND a.updated_at = now() AND a.submitted_at = NEW.signed_at_utc) THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'ATTESTATION_ROW_FORBIDDEN' USING ERRCODE = '42501';
END $$;

DROP TRIGGER trg_webauthn_challenge_delete_guard ON ops.admin_webauthn_challenge;
DROP FUNCTION ops.guard_webauthn_challenge_delete();

CREATE OR REPLACE FUNCTION ops.guard_ticket_ops_update() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF NOT ops.session_is_ops_api() THEN RETURN NEW; END IF;
  IF (NEW.status, NEW.assignee_admin_id, NEW.resolution_note, NEW.resolved_by_admin_id, NEW.resolved_at)
     IS NOT DISTINCT FROM (OLD.status, OLD.assignee_admin_id, OLD.resolution_note, OLD.resolved_by_admin_id, OLD.resolved_at) THEN RETURN NEW; END IF;    -- another raise of the same ticket
  IF OLD.status = 'OPEN' AND NEW.status = 'IN_PROGRESS'
     AND (NEW.resolution_note, NEW.resolved_by_admin_id, NEW.resolved_at) IS NOT DISTINCT FROM (OLD.resolution_note, OLD.resolved_by_admin_id, OLD.resolved_at)
     AND EXISTS (SELECT 1 FROM ops.admin_user u WHERE u.id = NEW.assignee_admin_id AND u.status = 'ACTIVE') THEN RETURN NEW; END IF;
  IF OLD.status IN ('OPEN', 'IN_PROGRESS') AND NEW.status IN ('RESOLVED', 'DISMISSED') AND NEW.resolved_at = now() AND NEW.resolution_note IS NOT NULL
     AND NEW.assignee_admin_id IS NOT DISTINCT FROM OLD.assignee_admin_id
     AND (EXISTS (SELECT 1 FROM ops.admin_user u WHERE u.id = NEW.resolved_by_admin_id AND u.status = 'ACTIVE')
          OR (NEW.resolved_by_admin_id IS NULL AND OLD.auto_resolvable AND NEW.status = 'RESOLVED')) THEN RETURN NEW; END IF;    -- the second is ops.ticket_auto_resolve
  RAISE EXCEPTION 'TICKET_TRANSITION_FORBIDDEN' USING ERRCODE = '42501';
END $$;

CREATE OR REPLACE FUNCTION ops.raise_ticket_once(p_id uuid, p_priority text, p_category text, p_dedupe_key text, p_summary jsonb) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ticket-once:' || p_dedupe_key, 0));
  IF EXISTS (SELECT 1 FROM ops.discrepancy_ticket t WHERE t.dedupe_key = p_dedupe_key) THEN RETURN NULL; END IF;
  RETURN ops.raise_ticket(p_id, p_priority, p_category, p_dedupe_key, NULL, NULL, NULL, NULL, p_summary, false);
END $$;

CREATE OR REPLACE FUNCTION ops.raise_ticket(p_id uuid, p_priority text, p_category text, p_dedupe_key text, p_applicant_id uuid, p_application_id uuid, p_wiki_node_id text, p_official_deadline_at timestamp with time zone, p_summary jsonb, p_auto_resolvable boolean) RETURNS uuid
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'ops', 'pg_temp'
    AS $$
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

ALTER TABLE ops.discrepancy_ticket DROP COLUMN ops_moved_unpaged_at;
ALTER TABLE ops.discrepancy_ticket DROP COLUMN raised_by_ops;
RESET ROLE;
