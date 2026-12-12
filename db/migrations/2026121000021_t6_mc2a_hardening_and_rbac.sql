-- migrate:up
-- T6 M-C2a cycle 2: hardening of the step-up plane + the founder-adjustable RBAC table (0001-0020 untouched, founder directive 2026-12-10).
--   R   ops.role_permission (+ change history, seed, role_may, set / reset definers)      A'  assert_step_up_in_tx reads the table
--   W   the WebAuthn challenge plane: write-once challenge, retained assertion, the ONE consume definer (reviewer M-1; replaces rev-2 F-A)
--   F-B grant / override rows bound to an in-tx step-up   F-C application clock trigger   F-D ops_api wiki read grants   F-E vault fact views
--   H-1 refund approval = LIVE REFUND_APPROVE membership + the shared core   H-2 manual-refund self-approval   K  per-flag step-up
--   M2  api_resolve_obligation narrowed (CAS + preconditions)   S  resumable sweep keyset + convergence / never-run alarms   V  k5 hardening
--
-- ADR (ENG-T6, corrected wording, architect M-C2 C2 section 1.3):
--   In-transaction step-up assertion (option A). `ops.assert_step_up_in_tx` proves, inside the database, that in this same transaction the only
--   consumption path `ops.consume_webauthn_challenge` consumed an unexpired, never-consumed STEP_UP challenge created for this admin, this action
--   and this payload hash. It also proves that this path recorded, write-once, a structurally well-formed WebAuthn assertion bound to that
--   challenge (`clientDataJSON` challenge and type, UP+UV flags, monotonic counter) from an unrevoked credential of an ACTIVE admin whose role
--   holds the capability in the live `ops.role_permission`. It does NOT prove that the assertion's signature is valid: PostgreSQL cannot verify
--   it, so signature validity is trusted to the ops-api process. The control therefore prevents bypassing the runner and replay. Against a
--   compromised ops-api login it is detective only, through the retained assertions and their independent re-verification (M-C3). It does not
--   reduce such a login below the `ops_admin`-equivalent capability set of ACTIVE admins.
SET LOCAL ROLE migrator;

-- R. ------------------------------------------------------------------------------------------------------------------------------
CREATE FUNCTION ops.canon_roles(p_roles text[]) RETURNS text[]
  LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog, pg_temp AS $$
  SELECT coalesce(pg_catalog.array_agg(s.r ORDER BY s.r), '{}'::text[])
    FROM (SELECT DISTINCT (x COLLATE "C") AS r FROM pg_catalog.unnest(p_roles) AS x WHERE x IS NOT NULL) s $$;

CREATE TABLE ops.role_permission (
  capability          text        NOT NULL PRIMARY KEY,
  kind                text        NOT NULL,
  roles               text[]      NOT NULL,
  default_roles       text[]      NOT NULL,
  ceiling             text[]      NOT NULL,
  version             bigint      NOT NULL DEFAULT 1,
  updated_at          timestamptz NOT NULL DEFAULT now(),
  updated_by_admin_id uuid        REFERENCES ops.admin_user(id),
  CONSTRAINT chk_rp_capability CHECK (capability ~ '^[A-Z][A-Z0-9_]{2,63}$' AND capability <> 'EXPORT_RAW'),               -- L1
  CONSTRAINT chk_rp_kind CHECK (kind IN ('STEP_UP_ACTION', 'ROUTE')),
  CONSTRAINT chk_rp_version CHECK (version >= 1 AND (version = 1) = (updated_by_admin_id IS NULL)),
  CONSTRAINT chk_rp_canonical CHECK (roles = ops.canon_roles(roles) AND default_roles = ops.canon_roles(default_roles)
                                     AND ceiling = ops.canon_roles(ceiling)),
  CONSTRAINT chk_rp_domain CHECK (ceiling <@ '{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}'::text[]),
  CONSTRAINT chk_rp_within_ceiling CHECK (roles <@ ceiling AND default_roles <@ ceiling),
  CONSTRAINT chk_rp_super_floor CHECK ('SUPER_ADMIN' = ANY (roles) AND 'SUPER_ADMIN' = ANY (default_roles)),              -- L4
  CONSTRAINT chk_rp_lock_break_glass CHECK (capability NOT IN ('BREAK_GLASS_APPLICANT_PII', 'BREAK_GLASS_DOCUMENT', 'DOCUMENT_BREAK_GLASS_READ')
                                            OR ceiling <@ '{OPS_MANAGER,SUPER_ADMIN}'::text[]),                          -- L3
  CONSTRAINT chk_rp_lock_role_admin CHECK (capability NOT IN ('ROLE_PERMISSION_SET', 'ROLE_PERMISSIONS_RESET')
                                           OR ceiling = '{SUPER_ADMIN}'::text[]),                                        -- L6
  CONSTRAINT chk_rp_lock_wiki_writers CHECK (capability NOT IN ('WIKI_HUMAN_EDIT', 'WIKI_UNQUARANTINE', 'WIKI_SCHEMA_DECISION',
      'WIKI_DISPLAY_NAMES_EDIT', 'WIKI_MANUAL_QUARANTINE', 'WIKI_ALLOWLIST_UPSERT', 'WIKI_CRAWL_TARGET_UPSERT', 'WIKI_CRAWL_TRIGGER',
      'WIKI_SEASONAL_BUILD') OR ceiling <@ '{OPS_MANAGER,SUPER_ADMIN,WIKI_EDITOR}'::text[]),                             -- L7
  CONSTRAINT chk_rp_lock_lg_full CHECK (capability <> 'LG_FULL_READ' OR ceiling <@ '{OPS_MANAGER,SUPER_ADMIN}'::text[]),  -- L8
  CONSTRAINT chk_rp_lock_allowlist CHECK (capability <> 'WIKI_ALLOWLIST_UPSERT' OR ceiling = '{SUPER_ADMIN}'::text[])     -- L9
);

CREATE FUNCTION ops.guard_role_permission_shape() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF (NEW.capability, NEW.kind, NEW.default_roles, NEW.ceiling) IS DISTINCT FROM (OLD.capability, OLD.kind, OLD.default_roles, OLD.ceiling) THEN
    RAISE EXCEPTION 'ROLE_PERMISSION_SHAPE_IMMUTABLE' USING ERRCODE = '42501'; END IF;
  IF NEW.version <> OLD.version + 1 THEN RAISE EXCEPTION 'ROLE_PERMISSION_VERSION_STEP' USING ERRCODE = '42501'; END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END $$;
CREATE TRIGGER trg_role_permission_shape BEFORE UPDATE ON ops.role_permission
  FOR EACH ROW EXECUTE FUNCTION ops.guard_role_permission_shape();

CREATE TABLE ops.role_permission_change (
  id                       bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  capability               text        NOT NULL REFERENCES ops.role_permission(capability),
  change_kind              text        NOT NULL CHECK (change_kind IN ('SET', 'RESET')),
  before_roles             text[]      NOT NULL,
  after_roles              text[]      NOT NULL,
  version_after            bigint      NOT NULL CHECK (version_after >= 2),
  admin_user_id            uuid        NOT NULL REFERENCES ops.admin_user(id),
  step_up_challenge_sha256 char(64)    NOT NULL CHECK (step_up_challenge_sha256 ~ '^[0-9a-f]{64}$'),
  reason                   text        NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 3 AND 500 AND reason !~ '[[:cntrl:]]'),
  changed_at               timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_rpc_changed CHECK (before_roles IS DISTINCT FROM after_roles)
);
CREATE INDEX ix_rpc_capability ON ops.role_permission_change (capability, id DESC);
CREATE TRIGGER trg_rpc_no_mut BEFORE DELETE OR UPDATE ON ops.role_permission_change FOR EACH ROW EXECUTE FUNCTION ops.forbid_audit_mutation();
CREATE TRIGGER trg_rpc_no_trunc BEFORE TRUNCATE ON ops.role_permission_change FOR EACH STATEMENT EXECUTE FUNCTION ops.forbid_audit_mutation();

INSERT INTO ops.role_permission (capability, kind, roles, default_roles, ceiling)
SELECT v.c, v.k, v.d::text[], v.d::text[], v.x::text[] FROM (VALUES
  ('BREAK_GLASS_APPLICANT_PII','STEP_UP_ACTION','{OPS_MANAGER,SUPER_ADMIN}','{OPS_MANAGER,SUPER_ADMIN}'),
  ('BREAK_GLASS_DOCUMENT',     'STEP_UP_ACTION','{OPS_MANAGER,SUPER_ADMIN}','{OPS_MANAGER,SUPER_ADMIN}'),
  ('BREAKER_CLEAR',            'STEP_UP_ACTION','{SUPER_ADMIN}','{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}'),
  ('CRAWLER_PAUSE_SET',        'STEP_UP_ACTION','{OPS_MANAGER,SUPER_ADMIN}','{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}'),
  ('DOC_OVERRIDE',             'STEP_UP_ACTION','{OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN}','{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}'),
  ('FEEDBACK_COMMENT_REDACT',  'STEP_UP_ACTION','{OPS_MANAGER,SUPER_ADMIN}','{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}'),
  ('FLAG_SET',                 'STEP_UP_ACTION','{SUPER_ADMIN}','{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}'),
  ('HUMAN_TAKEOVER',           'STEP_UP_ACTION','{OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN}','{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}'),
  ('MANUAL_REFUND_REQUEST',    'STEP_UP_ACTION','{OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN}','{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}'),
  ('OPS_MAIL_RESEND',          'STEP_UP_ACTION','{OPS_MANAGER,SUPER_ADMIN}','{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}'),
  ('ORDER_PII_REDACT',         'STEP_UP_ACTION','{OPS_MANAGER,SUPER_ADMIN}','{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}'),
  ('PROFILE_CORRECTION',       'STEP_UP_ACTION','{OPS_MANAGER,SUPER_ADMIN}','{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}'),
  ('PROMO_MINT',               'STEP_UP_ACTION','{OPS_MANAGER,SUPER_ADMIN}','{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}'),
  ('REFUND_APPROVE',           'STEP_UP_ACTION','{OPS_MANAGER,SUPER_ADMIN}','{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}'),
  ('ROLE_PERMISSION_SET',      'STEP_UP_ACTION','{SUPER_ADMIN}','{SUPER_ADMIN}'),
  ('ROLE_PERMISSIONS_RESET',   'STEP_UP_ACTION','{SUPER_ADMIN}','{SUPER_ADMIN}'),
  ('SETTLEMENT_RESOLVE',       'STEP_UP_ACTION','{OPS_MANAGER,SUPER_ADMIN}','{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}'),
  ('SIBLING_CARD_OVERRIDE',    'STEP_UP_ACTION','{OPS_MANAGER,SUPER_ADMIN}','{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}'),
  ('WIKI_ALLOWLIST_UPSERT',    'STEP_UP_ACTION','{SUPER_ADMIN}','{SUPER_ADMIN}'),
  ('WIKI_CRAWL_TARGET_UPSERT', 'STEP_UP_ACTION','{OPS_MANAGER,SUPER_ADMIN,WIKI_EDITOR}','{OPS_MANAGER,SUPER_ADMIN,WIKI_EDITOR}'),
  ('WIKI_CRAWL_TRIGGER',       'STEP_UP_ACTION','{OPS_MANAGER,SUPER_ADMIN}','{OPS_MANAGER,SUPER_ADMIN,WIKI_EDITOR}'),
  ('WIKI_DISPLAY_NAMES_EDIT',  'STEP_UP_ACTION','{OPS_MANAGER,SUPER_ADMIN,WIKI_EDITOR}','{OPS_MANAGER,SUPER_ADMIN,WIKI_EDITOR}'),
  ('WIKI_HUMAN_EDIT',          'STEP_UP_ACTION','{OPS_MANAGER,SUPER_ADMIN,WIKI_EDITOR}','{OPS_MANAGER,SUPER_ADMIN,WIKI_EDITOR}'),
  ('WIKI_MANUAL_QUARANTINE',   'STEP_UP_ACTION','{OPS_MANAGER,SUPER_ADMIN,WIKI_EDITOR}','{OPS_MANAGER,SUPER_ADMIN,WIKI_EDITOR}'),
  ('WIKI_SCHEMA_DECISION',     'STEP_UP_ACTION','{OPS_MANAGER,SUPER_ADMIN,WIKI_EDITOR}','{OPS_MANAGER,SUPER_ADMIN,WIKI_EDITOR}'),
  ('WIKI_SEASONAL_BUILD',      'STEP_UP_ACTION','{OPS_MANAGER,SUPER_ADMIN}','{OPS_MANAGER,SUPER_ADMIN,WIKI_EDITOR}'),
  ('WIKI_UNQUARANTINE',        'STEP_UP_ACTION','{OPS_MANAGER,SUPER_ADMIN,WIKI_EDITOR}','{OPS_MANAGER,SUPER_ADMIN,WIKI_EDITOR}'),
  ('APPLICANT_360_READ',       'ROUTE','{OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN}','{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}'),
  ('APPLICANT_MESSAGE_SEND',   'ROUTE','{OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN}','{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}'),
  ('APPLICATION_OPS_WORK',     'ROUTE','{OPS_MANAGER,SUPER_ADMIN}','{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}'),
  ('AUDIT_LOG_READ',           'ROUTE','{FINANCE_ANALYST,OPS_MANAGER,SUPER_ADMIN}','{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}'),
  ('DOCUMENT_BREAK_GLASS_READ','ROUTE','{OPS_MANAGER,SUPER_ADMIN}','{OPS_MANAGER,SUPER_ADMIN}'),
  ('INBOX_READ',               'ROUTE','{OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}','{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}'),
  ('INBOX_WORK',               'ROUTE','{OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}','{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}'),
  ('LG_AGGREGATE_READ',        'ROUTE','{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}','{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}'),
  ('LG_FULL_READ',             'ROUTE','{OPS_MANAGER,SUPER_ADMIN}','{OPS_MANAGER,SUPER_ADMIN}'),
  ('LG_LOOP_WORK',             'ROUTE','{OPS_MANAGER,SUPER_ADMIN}','{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}'),
  ('OBS_CORE_READ',            'ROUTE','{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN}','{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}'),
  ('OBS_FINANCE_READ',         'ROUTE','{FINANCE_ANALYST,OPS_MANAGER,SUPER_ADMIN}','{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}'),
  ('PORTALS_HEALTH_READ',      'ROUTE','{OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN}','{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}'),
  ('REFUND_LEDGER_READ',       'ROUTE','{FINANCE_ANALYST,OPS_MANAGER,SUPER_ADMIN}','{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}'),
  ('ROLE_PERMISSIONS_READ',    'ROUTE','{SUPER_ADMIN}','{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}'),
  ('TELEMETRY_READ',           'ROUTE','{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}','{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}'),
  ('WIKI_CRAWLER_READ',        'ROUTE','{OPS_MANAGER,SUPER_ADMIN,WIKI_EDITOR}','{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}'),
  ('WIKI_STUDIO_READ',         'ROUTE','{OPS_MANAGER,SUPER_ADMIN,WIKI_EDITOR}','{FINANCE_ANALYST,OPS_MANAGER,STUDENT_SUPPORT,SUPER_ADMIN,WIKI_EDITOR}')
) AS v(c, k, d, x);

CREATE FUNCTION ops.role_may(p_role text, p_capability text) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT coalesce((SELECT p_role = ANY (p.roles) FROM ops.role_permission p WHERE p.capability = p_capability), false) $$;

CREATE FUNCTION ops.revoke_break_glass_outside(p_capability text, p_roles text[]) RETURNS integer
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_n integer;
BEGIN
  IF p_capability NOT IN ('BREAK_GLASS_APPLICANT_PII', 'BREAK_GLASS_DOCUMENT', 'DOCUMENT_BREAK_GLASS_READ') THEN RETURN 0; END IF;
  UPDATE ops.break_glass_grant g SET revoked_at = pg_catalog.now()
   WHERE g.revoked_at IS NULL AND g.expires_at > pg_catalog.now()
     AND g.target_kind = CASE WHEN p_capability = 'BREAK_GLASS_APPLICANT_PII' THEN 'APPLICANT_PII' ELSE 'DOCUMENT' END
     AND g.admin_user_id IN (SELECT u.id FROM ops.admin_user u WHERE NOT (u.role = ANY (p_roles)));
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END $$;

-- A'. the 0020 assertion now also requires the LIVE capability (every api_* wrapper, fn_redact_comment, break-glass, sibling, settlement) ----
CREATE OR REPLACE FUNCTION ops.assert_step_up_in_tx(p_admin_id uuid, p_challenge_sha char(64), p_action text) RETURNS text
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_role text;
BEGIN
  SELECT u.role INTO v_role
    FROM ops.admin_webauthn_challenge c JOIN ops.admin_user u ON u.id = c.admin_user_id
   WHERE c.challenge_sha256 = p_challenge_sha AND c.admin_user_id = p_admin_id AND c.purpose = 'STEP_UP'
     AND c.action_type = p_action AND c.consumed_at = pg_catalog.now() AND u.status = 'ACTIVE';
  IF NOT FOUND THEN RAISE EXCEPTION 'STEP_UP_NOT_CONSUMED_IN_TX' USING ERRCODE = '42501'; END IF;
  IF NOT ops.role_may(v_role, p_action) THEN RAISE EXCEPTION 'CAPABILITY_NOT_GRANTED' USING ERRCODE = '42501'; END IF;
  RETURN v_role;
END $$;

-- the role-permission definers (after A': they PERFORM the assertion) -------------------------------------------------------------------
CREATE FUNCTION ops.api_set_role_permission(p_admin_id uuid, p_challenge_sha char(64), p_capability text, p_roles text[],
    p_expected_version bigint, p_reason text)
  RETURNS TABLE (out_before text[], out_after text[], out_version bigint, out_change_id bigint)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_role text; v_row ops.role_permission%ROWTYPE; v_sha text; v_change bigint;
BEGIN
  IF p_capability IS NULL OR p_capability !~ '^[A-Z][A-Z0-9_]{2,63}$' OR p_roles IS NULL OR p_roles <> ops.canon_roles(p_roles)
     OR p_expected_version IS NULL OR p_expected_version < 1 OR p_reason IS NULL OR p_reason ~ '[[:cntrl:]]'
     OR pg_catalog.char_length(pg_catalog.btrim(p_reason)) NOT BETWEEN 3 AND 500 THEN
    RAISE EXCEPTION 'ROLE_PERMISSION_ARGS_INVALID' USING ERRCODE = '22023'; END IF;
  v_role := ops.assert_step_up_in_tx(p_admin_id, p_challenge_sha, 'ROLE_PERMISSION_SET');
  IF v_role <> 'SUPER_ADMIN' THEN RAISE EXCEPTION 'ROLE_PERMISSION_ADMIN_ROLE' USING ERRCODE = '42501'; END IF;          -- L6
  v_sha := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.format(
             '{"capability":%s,"expected_version":%s,"reason":%s,"roles":%s}',
             pg_catalog.to_json(p_capability)::text, p_expected_version::text, pg_catalog.to_json(p_reason)::text,
             pg_catalog.to_json(p_roles)::text), 'UTF8')), 'hex');
  IF NOT EXISTS (SELECT 1 FROM ops.admin_webauthn_challenge c WHERE c.challenge_sha256 = p_challenge_sha AND c.payload_sha256 = v_sha) THEN
    RAISE EXCEPTION 'ROLE_PERMISSION_PAYLOAD_UNBOUND' USING ERRCODE = '42501'; END IF;
  SELECT * INTO v_row FROM ops.role_permission p WHERE p.capability = p_capability FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'ROLE_PERMISSION_UNKNOWN' USING ERRCODE = 'P0002'; END IF;
  IF v_row.version <> p_expected_version THEN RAISE EXCEPTION 'ROLE_PERMISSION_STALE' USING ERRCODE = '55000'; END IF;
  IF NOT (p_roles <@ v_row.ceiling) OR NOT ('SUPER_ADMIN' = ANY (p_roles)) THEN
    RAISE EXCEPTION 'ROLE_PERMISSION_LOCKED' USING ERRCODE = '42501'; END IF;
  IF p_roles = v_row.roles THEN RAISE EXCEPTION 'ROLE_PERMISSION_NO_CHANGE' USING ERRCODE = '22023'; END IF;
  UPDATE ops.role_permission p SET roles = p_roles, version = v_row.version + 1, updated_by_admin_id = p_admin_id
   WHERE p.capability = p_capability;
  INSERT INTO ops.role_permission_change (capability, change_kind, before_roles, after_roles, version_after, admin_user_id,
                                          step_up_challenge_sha256, reason)
  VALUES (p_capability, 'SET', v_row.roles, p_roles, v_row.version + 1, p_admin_id, p_challenge_sha, p_reason)
  RETURNING id INTO v_change;
  PERFORM ops.revoke_break_glass_outside(p_capability, p_roles);
  RETURN QUERY SELECT v_row.roles, p_roles, v_row.version + 1, v_change;
END $$;

-- epoch = sum(version): +1 per row change, read only after every row is locked
CREATE FUNCTION ops.api_reset_role_permissions(p_admin_id uuid, p_challenge_sha char(64), p_expected_epoch bigint, p_reason text)
  RETURNS TABLE (out_capability text, out_before text[], out_after text[], out_change_id bigint)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_role text; v_sha text; v_epoch bigint; r record; v_change bigint;
BEGIN
  IF p_expected_epoch IS NULL OR p_reason IS NULL OR p_reason ~ '[[:cntrl:]]'
     OR pg_catalog.char_length(pg_catalog.btrim(p_reason)) NOT BETWEEN 3 AND 500 THEN
    RAISE EXCEPTION 'ROLE_PERMISSION_ARGS_INVALID' USING ERRCODE = '22023'; END IF;
  v_role := ops.assert_step_up_in_tx(p_admin_id, p_challenge_sha, 'ROLE_PERMISSIONS_RESET');
  IF v_role <> 'SUPER_ADMIN' THEN RAISE EXCEPTION 'ROLE_PERMISSION_ADMIN_ROLE' USING ERRCODE = '42501'; END IF;
  v_sha := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.format('{"expected_epoch":%s,"reason":%s}',
             p_expected_epoch::text, pg_catalog.to_json(p_reason)::text), 'UTF8')), 'hex');
  IF NOT EXISTS (SELECT 1 FROM ops.admin_webauthn_challenge c WHERE c.challenge_sha256 = p_challenge_sha AND c.payload_sha256 = v_sha) THEN
    RAISE EXCEPTION 'ROLE_PERMISSION_PAYLOAD_UNBOUND' USING ERRCODE = '42501'; END IF;
  PERFORM 1 FROM ops.role_permission p ORDER BY p.capability FOR UPDATE;
  SELECT coalesce(sum(p.version), 0)::bigint INTO v_epoch FROM ops.role_permission p;
  IF v_epoch <> p_expected_epoch THEN RAISE EXCEPTION 'ROLE_PERMISSION_STALE' USING ERRCODE = '55000'; END IF;
  FOR r IN SELECT p.capability, p.roles, p.default_roles, p.version FROM ops.role_permission p
            WHERE p.roles <> p.default_roles ORDER BY p.capability LOOP
    UPDATE ops.role_permission p SET roles = r.default_roles, version = r.version + 1, updated_by_admin_id = p_admin_id
     WHERE p.capability = r.capability;
    INSERT INTO ops.role_permission_change (capability, change_kind, before_roles, after_roles, version_after, admin_user_id,
                                            step_up_challenge_sha256, reason)
    VALUES (r.capability, 'RESET', r.roles, r.default_roles, r.version + 1, p_admin_id, p_challenge_sha, p_reason)
    RETURNING id INTO v_change;
    PERFORM ops.revoke_break_glass_outside(r.capability, r.default_roles);
    out_capability := r.capability; out_before := r.roles; out_after := r.default_roles; out_change_id := v_change;
    RETURN NEXT;
  END LOOP;
END $$;

-- W. WebAuthn challenge plane (reviewer M-1; supersedes rev-2 F-A) ------------------------------------------------------------------
CREATE FUNCTION ops.guard_webauthn_challenge() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF current_user = 'migrator' THEN RETURN NEW; END IF;      -- test fixtures only: no migrator-owned code inserts challenges
    IF NEW.consumed_at IS NOT NULL THEN RAISE EXCEPTION 'CHALLENGE_INSERT_CONSUMED' USING ERRCODE = '42501'; END IF;
    NEW.created_at := pg_catalog.now();                          -- the TTL CHECKs now bind to the real insert time
    IF NEW.expires_at <= NEW.created_at THEN RAISE EXCEPTION 'CHALLENGE_TTL_INVALID' USING ERRCODE = '23514'; END IF;
    RETURN NEW;
  END IF;
  -- UPDATE, every role incl. migrator (the consume definer runs as migrator): consumed_at NULL -> now(), nothing else moves
  IF OLD.consumed_at IS NOT NULL THEN RAISE EXCEPTION 'CHALLENGE_ALREADY_CONSUMED' USING ERRCODE = '42501'; END IF;
  IF NEW.consumed_at IS DISTINCT FROM pg_catalog.now()
     OR (pg_catalog.to_jsonb(NEW) - 'consumed_at') IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - 'consumed_at') THEN
    RAISE EXCEPTION 'CHALLENGE_CONSUME_INVALID' USING ERRCODE = '42501'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_webauthn_challenge_guard BEFORE INSERT OR UPDATE ON ops.admin_webauthn_challenge
  FOR EACH ROW EXECUTE FUNCTION ops.guard_webauthn_challenge();

-- the retained assertion: evidence for the M-C3 auditor; its PK also closes replay after the 30-day challenge purge.
-- No FK, on purpose: evidence outlives credential and admin rows.
CREATE TABLE ops.admin_webauthn_assertion (
  challenge_sha256    char(64)    NOT NULL PRIMARY KEY CHECK (challenge_sha256 ~ '^[0-9a-f]{64}$'),
  purpose             text        NOT NULL CHECK (purpose IN ('LOGIN', 'STEP_UP')),
  admin_user_id       uuid        NOT NULL,
  action_type         text,
  payload_sha256      char(64),
  credential_id       bytea       NOT NULL,
  asserted_sign_count bigint      NOT NULL CHECK (asserted_sign_count BETWEEN 0 AND 4294967295),
  client_data_json    bytea       NOT NULL CHECK (octet_length(client_data_json) BETWEEN 32 AND 4096),
  authenticator_data  bytea       NOT NULL CHECK (octet_length(authenticator_data) BETWEEN 37 AND 1024),
  signature           bytea       NOT NULL CHECK (octet_length(signature) BETWEEN 8 AND 1024),
  consumed_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_awa_step_up_shape CHECK (purpose <> 'STEP_UP' OR (action_type IS NOT NULL AND payload_sha256 IS NOT NULL))
);
CREATE INDEX ix_awa_admin_time ON ops.admin_webauthn_assertion (admin_user_id, consumed_at DESC);
CREATE TRIGGER trg_awa_no_mut BEFORE DELETE OR UPDATE ON ops.admin_webauthn_assertion FOR EACH ROW EXECUTE FUNCTION ops.forbid_audit_mutation();
CREATE TRIGGER trg_awa_no_trunc BEFORE TRUNCATE ON ops.admin_webauthn_assertion FOR EACH STATEMENT EXECUTE FUNCTION ops.forbid_audit_mutation();

CREATE FUNCTION ops.consume_webauthn_challenge(p_challenge_sha char(64), p_purpose text, p_admin_id uuid, p_credential_id bytea,
    p_new_sign_count bigint, p_client_data_json bytea, p_authenticator_data bytea, p_signature bytea)
  RETURNS text                                                   -- the admin's role
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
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
END $$;

REVOKE UPDATE (consumed_at) ON ops.admin_webauthn_challenge FROM ops_api;
REVOKE EXECUTE ON FUNCTION ops.fn_advance_credential_counter(bytea, bigint) FROM ops_api;
REVOKE ALL ON FUNCTION ops.consume_webauthn_challenge(char, text, uuid, bytea, bigint, bytea, bytea, bytea),
  ops.guard_webauthn_challenge() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ops.consume_webauthn_challenge(char, text, uuid, bytea, bigint, bytea, bytea, bytea) TO ops_api;
GRANT SELECT ON ops.admin_webauthn_assertion TO wiki_writer;     -- curator section 5.2(d) verifies the STORED assertion

-- F-B. grant / override rows bound to an in-tx step-up; break-glass keeps its hard-coded L3 floor -------------------------------------
CREATE FUNCTION ops.guard_break_glass_grant() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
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
CREATE TRIGGER trg_break_glass_guard BEFORE INSERT OR UPDATE ON ops.break_glass_grant
  FOR EACH ROW EXECUTE FUNCTION ops.guard_break_glass_grant();

CREATE FUNCTION ops.guard_sibling_card_override() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  NEW.created_at := pg_catalog.now();
  PERFORM ops.assert_step_up_in_tx(NEW.admin_user_id, NEW.step_up_challenge_sha256, 'SIBLING_CARD_OVERRIDE');   -- table-driven, no floor
  RETURN NEW;
END $$;
CREATE TRIGGER trg_sibling_override_step_up BEFORE INSERT ON ops.sibling_card_override
  FOR EACH ROW EXECUTE FUNCTION ops.guard_sibling_card_override();

-- F-C. application clock ---------------------------------------------------------------------------------------------------------
CREATE FUNCTION apps.bump_application_clock_updated_at() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.updated_at IS NOT DISTINCT FROM OLD.updated_at
     AND (NEW.status, NEW.decision_outcome, NEW.decided_at, NEW.closed_at, NEW.official_deadline_at)
         IS DISTINCT FROM (OLD.status, OLD.decision_outcome, OLD.decided_at, OLD.closed_at, OLD.official_deadline_at) THEN
    NEW.updated_at := pg_catalog.now();
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_application_zz_clock_updated_at BEFORE UPDATE ON apps.application
  FOR EACH ROW EXECUTE FUNCTION apps.bump_application_clock_updated_at();

-- F-D. ops-api reads the Wiki without wiki_reader membership. schema.sql has NO ops_api grant on any wiki.* table [VERIFIED :9663-9775],
-- so every line is new and the down REVOKE restores the pre-0021 ACL exactly. (wiki.crawl_run is created in 0022.)
GRANT SELECT ON wiki.curator_request_outcome, wiki.human_edit_receipt, wiki.schema_candidate, wiki.node_revision,
  wiki.destination_country_rule, wiki.city_profile, wiki.origin_equivalency_rule, wiki.university, wiki.university_housing,
  wiki.program_season_spec, wiki.crawl_target, wiki.official_domain_allowlist, wiki.source_snapshot TO ops_api;

-- F-E. vault fact views ------------------------------------------------------------------------------------------------------------
CREATE VIEW vault.document_checklist_facts_v WITH (security_barrier = true) AS
  SELECT d.id AS document_id, d.applicant_id, d.slot_group_id, d.size_bytes, d.mime, d.expires_on, d.created_at,
         CASE WHEN pg_catalog.jsonb_typeof(d.report_json -> 'pages') = 'number' THEN (d.report_json ->> 'pages')::numeric END AS pages
    FROM vault.document d WHERE d.validation_status = 'VALIDATED' AND d.clean_blob IS NOT NULL;
CREATE VIEW vault.document_issue_facts_v WITH (security_barrier = true) AS
  SELECT d.id AS document_id, d.applicant_id, d.document_type,
         CASE WHEN pg_catalog.jsonb_typeof(d.report_json -> 'reason_codes') = 'array'
              THEN ARRAY(SELECT x #>> '{}' FROM pg_catalog.jsonb_array_elements(d.report_json -> 'reason_codes') x
                          WHERE pg_catalog.jsonb_typeof(x) = 'string')
              ELSE '{}'::text[] END AS reason_codes
    FROM vault.document d;
GRANT SELECT ON vault.document_checklist_facts_v, vault.document_issue_facts_v TO app_core;

-- H-1. refund approval = LIVE REFUND_APPROVE membership (approval-time check, approver_role is the snapshot); caps and L5 hard-coded --------
ALTER TABLE commerce.refund_approval_request DROP CONSTRAINT refund_approval_request_approver_role_check;
ALTER TABLE commerce.refund_approval_request ADD CONSTRAINT refund_approval_request_approver_role_check
  CHECK (approver_role IS NULL OR approver_role IN ('FINANCE_ANALYST','OPS_MANAGER','STUDENT_SUPPORT','SUPER_ADMIN','WIKI_EDITOR'));

CREATE FUNCTION commerce.refund_approve_core(p_request_id uuid, p_admin_user_id uuid, p_challenge_sha char(64), p_action text, p_payload_sha text)
  RETURNS TABLE (obligation_id uuid, newly_approved boolean)
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_req commerce.refund_approval_request%ROWTYPE; v_admin ops.admin_user%ROWTYPE;
BEGIN
  SELECT * INTO v_req FROM commerce.refund_approval_request r WHERE r.id = p_request_id FOR UPDATE;
  IF NOT FOUND OR v_req.status <> 'PENDING_APPROVAL'
     OR NOT (p_action = 'REFUND_APPROVE'
             OR (p_action = 'MANUAL_REFUND_REQUEST' AND v_req.category = 'OPS_MANUAL' AND v_req.created_at = pg_catalog.now())) THEN  -- L5
    RAISE EXCEPTION 'REFUND_APPROVE_CORE_STATE' USING ERRCODE = '42501'; END IF;
  SELECT * INTO v_admin FROM ops.admin_user u WHERE u.id = p_admin_user_id;
  IF NOT FOUND OR v_admin.status <> 'ACTIVE' OR NOT ops.role_may(v_admin.role, 'REFUND_APPROVE') THEN
    RAISE EXCEPTION 'REFUND_APPROVER_ROLE' USING ERRCODE = '42501'; END IF;
  IF v_admin.role <> 'SUPER_ADMIN' AND (v_req.amount_eur_cents IS NULL
       OR v_req.amount_eur_cents > coalesce(v_admin.refund_cap_eur_cents, 0)
       OR EXISTS (SELECT 1 FROM commerce.settlement_obligation s
                   WHERE s.refund_approval_request_id = p_request_id AND s.kind = 'FULL_REFUND')) THEN
    RAISE EXCEPTION 'REFUND_APPROVAL_CAP_EXCEEDED' USING ERRCODE = '42501'; END IF;
  IF NOT EXISTS (SELECT 1 FROM ops.admin_webauthn_challenge c
                  WHERE c.challenge_sha256 = p_challenge_sha AND c.admin_user_id = p_admin_user_id AND c.purpose = 'STEP_UP'
                    AND c.action_type = p_action AND c.payload_sha256 = p_payload_sha AND c.consumed_at = pg_catalog.now()) THEN
    RAISE EXCEPTION 'REFUND_APPROVAL_STEP_UP_MISSING' USING ERRCODE = '42501'; END IF;
  UPDATE commerce.refund_approval_request SET status = 'APPROVED', approved_at = pg_catalog.now(), approved_by_admin_id = p_admin_user_id,
         approver_role = v_admin.role, step_up_challenge_sha256 = p_challenge_sha WHERE id = p_request_id;
  RETURN QUERY WITH u AS (
    UPDATE commerce.settlement_obligation s SET status = 'PENDING', released_at = pg_catalog.now(), updated_at = pg_catalog.now()
     WHERE s.refund_approval_request_id = p_request_id AND s.status = 'AWAITING_APPROVAL' RETURNING s.id)
    SELECT u.id, true FROM u ORDER BY u.id;
END $$;
REVOKE ALL ON FUNCTION commerce.refund_approve_core(uuid, uuid, char, text, text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION commerce.approve_refund_request(p_request_id uuid, p_admin_user_id uuid, p_step_up_challenge_sha256 character)
  RETURNS TABLE(obligation_id uuid, newly_approved boolean)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_req commerce.refund_approval_request%ROWTYPE;
BEGIN
  SELECT * INTO v_req FROM commerce.refund_approval_request r WHERE r.id = p_request_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'REFUND_REQUEST_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  IF v_req.status = 'APPROVED' THEN
    RETURN QUERY SELECT s.id, false FROM commerce.settlement_obligation s WHERE s.refund_approval_request_id = p_request_id ORDER BY s.id;
    RETURN;
  END IF;
  RETURN QUERY SELECT c.obligation_id, c.newly_approved FROM commerce.refund_approve_core(p_request_id, p_admin_user_id,
    p_step_up_challenge_sha256, 'REFUND_APPROVE',
    pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.format(
      '{"amount_eur_cents":%s,"group_key":%s,"request_id":%s}',
      coalesce(v_req.amount_eur_cents::text, 'null'), pg_catalog.to_json(v_req.group_key)::text,
      pg_catalog.to_json(v_req.id::text)::text), 'UTF8')), 'hex')) c;
END $$;

-- H-2. self-approval of a staff MANUAL_REFUND_REQUEST: only when the creator's role holds REFUND_APPROVE and the amount is in its cap ----------
CREATE FUNCTION commerce.api_self_approve_manual_refund(p_request_id uuid, p_admin_user_id uuid, p_challenge_sha char(64), p_reason_code text)
  RETURNS TABLE (obligation_id uuid, newly_approved boolean)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_req commerce.refund_approval_request%ROWTYPE;
BEGIN
  IF p_reason_code IS NULL OR p_reason_code !~ '^[A-Z][A-Z0-9_]{2,63}$' THEN
    RAISE EXCEPTION 'MANUAL_REFUND_REASON_INVALID' USING ERRCODE = '22023'; END IF;
  SELECT * INTO v_req FROM commerce.refund_approval_request r WHERE r.id = p_request_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'REFUND_REQUEST_NOT_FOUND' USING ERRCODE = 'P0002'; END IF;
  IF v_req.category <> 'OPS_MANUAL' OR v_req.status <> 'PENDING_APPROVAL' OR v_req.created_at <> pg_catalog.now()
     OR NOT EXISTS (SELECT 1 FROM commerce.settlement_obligation s WHERE s.refund_approval_request_id = v_req.id) THEN
    RAISE EXCEPTION 'MANUAL_REFUND_SELF_APPROVAL_INVALID' USING ERRCODE = '42501'; END IF;
  RETURN QUERY SELECT c.obligation_id, c.newly_approved FROM commerce.refund_approve_core(v_req.id, p_admin_user_id, p_challenge_sha,
    'MANUAL_REFUND_REQUEST',
    pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.format(
      '{"amount_eur_cents":%s,"order_id":%s,"reason_code":%s,"request_id":%s}',
      v_req.amount_eur_cents::text, pg_catalog.to_json(v_req.order_id::text)::text,
      pg_catalog.to_json(p_reason_code)::text, pg_catalog.to_json(v_req.id::text)::text), 'UTF8')), 'hex')) c;
END $$;
REVOKE ALL ON FUNCTION commerce.api_self_approve_manual_refund(uuid, uuid, char, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commerce.api_self_approve_manual_refund(uuid, uuid, char, text) TO ops_api;

-- K. per-flag step-up: an ops_api flag write needs an in-tx consumed challenge for the flag's action, held live by the writer's role.
-- Only ops_api (column grants) and migrator-owned definers (WF-15 breakers, exempt) can write this table [VERIFIED grants].
CREATE FUNCTION ops.guard_feature_flag_step_up() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF current_user = 'migrator' THEN RETURN NEW; END IF;
  IF NOT EXISTS (SELECT 1 FROM ops.admin_webauthn_challenge c JOIN ops.admin_user u ON u.id = c.admin_user_id
                  WHERE c.admin_user_id = NEW.updated_by_admin_id AND c.purpose = 'STEP_UP' AND c.consumed_at = pg_catalog.now()
                    AND c.action_type = CASE NEW.flag_key WHEN 'crawler.paused' THEN 'CRAWLER_PAUSE_SET' ELSE 'FLAG_SET' END
                    AND u.status = 'ACTIVE' AND ops.role_may(u.role, c.action_type)) THEN
    RAISE EXCEPTION 'FLAG_STEP_UP_MISSING' USING ERRCODE = '42501'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_feature_flag_step_up BEFORE UPDATE ON ops.system_feature_flag
  FOR EACH ROW EXECUTE FUNCTION ops.guard_feature_flag_step_up();

-- M2. api_resolve_obligation narrowed (reviewer M-2). Lock order: caller L0 -> L1 -> L2, then this body takes L6 + the CAS.
DROP FUNCTION commerce.api_resolve_obligation(uuid, char, uuid, text, text, text, text, text, boolean);
CREATE FUNCTION commerce.api_resolve_obligation(p_admin_id uuid, p_challenge_sha char(64), p_obligation_id uuid, p_action text,
    p_expected_updated_at timestamptz, p_expected_attempts integer,
    p_resolution text, p_external_ref text, p_note_code text, p_ticket_ref text, p_payee_verified boolean) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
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
END $$;
REVOKE ALL ON FUNCTION commerce.api_resolve_obligation(uuid, char, uuid, text, timestamptz, integer, text, text, text, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commerce.api_resolve_obligation(uuid, char, uuid, text, timestamptz, integer, text, text, text, text, boolean) TO ops_api;

-- S. C-1 / M-4: resumable full keyset, convergence alarm, never-run alarm, no future watermark ------------------------------------
ALTER TABLE ops.sweep_watermark
  ADD COLUMN cursor_at           timestamptz,
  ADD COLUMN cursor_applicant_id uuid,
  ADD COLUMN pass_started_at     timestamptz,
  ADD COLUMN last_completed_at   timestamptz;
UPDATE ops.sweep_watermark SET last_completed_at = last_success_at;              -- a 0020 row always ended a completed pass or a partial one: treat as completed
ALTER TABLE ops.sweep_watermark ALTER COLUMN last_completed_at SET NOT NULL;
ALTER TABLE ops.sweep_watermark
  ADD CONSTRAINT chk_sw_cursor CHECK ((cursor_at IS NULL) = (cursor_applicant_id IS NULL) AND (cursor_at IS NULL) = (pass_started_at IS NULL)),
  ADD CONSTRAINT chk_sw_order CHECK (watermark_at <= last_success_at AND last_completed_at <= last_success_at
                                     AND (cursor_at IS NULL OR (cursor_at >= watermark_at AND cursor_at <= last_success_at))
                                     AND (pass_started_at IS NULL OR pass_started_at <= last_success_at));
INSERT INTO ops.sweep_watermark (sweep_key, watermark_at, last_success_at, last_run_id, last_completed_at)
VALUES ('vault-retention-recompute', 'epoch', now(), '00000000-0000-0000-0000-000000000000', now())
ON CONFLICT (sweep_key) DO NOTHING;                                               -- seeded: a sweep that never runs goes stale
CREATE FUNCTION ops.guard_sweep_watermark() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF current_user = 'migrator' THEN RETURN NEW; END IF;
  IF NEW.sweep_key <> OLD.sweep_key OR NEW.watermark_at < OLD.watermark_at THEN
    RAISE EXCEPTION 'SWEEP_WATERMARK_REGRESSION' USING ERRCODE = '42501'; END IF;
  IF OLD.cursor_at IS NOT NULL AND NEW.cursor_at IS NOT NULL
     AND (NEW.cursor_at, NEW.cursor_applicant_id) <= (OLD.cursor_at, OLD.cursor_applicant_id) THEN
    RAISE EXCEPTION 'SWEEP_NO_PROGRESS' USING ERRCODE = '42501'; END IF;       -- a stalled run cannot stamp success: the stale alarm fires
  NEW.last_success_at := pg_catalog.now();                                      -- + chk_sw_order => watermark_at <= now()
  NEW.last_completed_at := CASE WHEN NEW.cursor_at IS NULL THEN pg_catalog.now() ELSE OLD.last_completed_at END;
  RETURN NEW;
END $$;
CREATE TRIGGER trg_sweep_watermark_guard BEFORE UPDATE ON ops.sweep_watermark
  FOR EACH ROW EXECUTE FUNCTION ops.guard_sweep_watermark();
REVOKE INSERT ON ops.sweep_watermark FROM app_core;                             -- every sweep row is seeded by its migration
REVOKE ALL ON FUNCTION ops.guard_sweep_watermark() FROM PUBLIC;

-- V. k5 hardening (reviewer M-5, L-7). Column lists are identical to 0020 (CREATE OR REPLACE VIEW).
CREATE OR REPLACE VIEW tel.v_dual_buyer_live_k5 WITH (security_barrier = true) AS
  SELECT day, paid_by_role, sup AS suppressed,
         CASE WHEN sup THEN NULL ELSE paid_orders END AS paid_orders,
         CASE WHEN sup THEN NULL ELSE gross_eur_cents END AS gross_eur_cents
    FROM (SELECT m.day, m.paid_by_role, m.paid_orders, m.gross_eur_cents,
                 (m.paid_orders < 5
                  OR (pg_catalog.count(*) FILTER (WHERE m.paid_orders < 5) OVER w = 1
                      AND pg_catalog.row_number() OVER (w ORDER BY (m.paid_orders < 5) DESC, m.paid_orders, m.paid_by_role) = 2)) AS sup
            FROM tel.mv_dual_buyer_live m WINDOW w AS (PARTITION BY m.day)) x;
CREATE OR REPLACE VIEW tel.v_hook_to_revenue_k5 WITH (security_barrier = true) AS
  SELECT week, utm_source, utm_campaign, sup AS suppressed,
         CASE WHEN sup THEN NULL ELSE buyers END AS buyers,
         CASE WHEN sup THEN NULL ELSE paid_orders END AS paid_orders,
         CASE WHEN sup THEN NULL ELSE gross_eur_cents END AS gross_eur_cents
    FROM (SELECT m.week, m.utm_source, m.utm_campaign, m.buyers, m.paid_orders, m.gross_eur_cents,
                 (m.buyers < 5
                  OR (pg_catalog.count(*) FILTER (WHERE m.buyers < 5) OVER w = 1
                      AND pg_catalog.row_number() OVER (w ORDER BY (m.buyers < 5) DESC, m.buyers, m.utm_source, m.utm_campaign) = 2)) AS sup
            FROM tel.mv_hook_to_revenue m WINDOW w AS (PARTITION BY m.week)) x;
CREATE OR REPLACE VIEW fb.v_feedback_daily_k5 WITH (security_barrier = true) AS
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
            FROM fb.ai_feedback_event e
           WHERE e.created_at >= (((pg_catalog.now() AT TIME ZONE 'UTC')::date - 89)::timestamp AT TIME ZONE 'UTC')   -- L-7: 90 UTC days, sargable
           GROUP BY 1, 2, 3) g;
COMMENT ON VIEW tel.v_funnel_step_daily_k5 IS
  'k>=5 over distinct actors = applicant when known, else anonymous session (pre-login steps count sessions). Primary suppression only: steps are not a partition.';
COMMENT ON VIEW tel.v_weekly_cohorts_k5 IS 'k>=5 over distinct applicants. Primary suppression only: week offsets are not a partition.';
COMMENT ON VIEW tel.v_hook_to_revenue_k5 IS 'k>=5 over buyers; secondary suppression per week: never exactly one suppressed cell.';
COMMENT ON VIEW tel.v_dual_buyer_live_k5 IS 'k>=5 over paid orders; secondary suppression per day: never exactly one suppressed cell.';

-- grants (R) --------------------------------------------------------------------------------------------------------------------
GRANT SELECT ON ops.role_permission, ops.role_permission_change TO ops_api;
GRANT SELECT (capability, roles) ON ops.role_permission TO wiki_writer;
REVOKE ALL ON FUNCTION ops.role_may(text, text), ops.revoke_break_glass_outside(text, text[]),
  ops.api_set_role_permission(uuid, char, text, text[], bigint, text), ops.api_reset_role_permissions(uuid, char, bigint, text),
  ops.guard_break_glass_grant(), ops.guard_sibling_card_override() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ops.role_may(text, text) TO ops_api, wiki_writer;
GRANT EXECUTE ON FUNCTION ops.api_set_role_permission(uuid, char, text, text[], bigint, text),
  ops.api_reset_role_permissions(uuid, char, bigint, text) TO ops_api;
RESET ROLE;

-- migrate:down
SET LOCAL ROLE migrator;
DO $$ BEGIN   -- down guards (G2 "T6 down guards tested"): never lose founder history, step-up evidence or break the restored CHECK
  IF EXISTS (SELECT 1 FROM ops.role_permission_change) THEN RAISE EXCEPTION '0021_DOWN_BLOCKED_RBAC_HISTORY'; END IF;
  IF EXISTS (SELECT 1 FROM ops.admin_webauthn_assertion) THEN RAISE EXCEPTION '0021_DOWN_BLOCKED_WEBAUTHN_EVIDENCE'; END IF;
  IF EXISTS (SELECT 1 FROM commerce.refund_approval_request WHERE approver_role IN ('STUDENT_SUPPORT','WIKI_EDITOR')) THEN
    RAISE EXCEPTION '0021_DOWN_BLOCKED_APPROVER_ROLE'; END IF;
END $$;
-- V (0020 bodies verbatim, comments removed)
CREATE OR REPLACE VIEW tel.v_dual_buyer_live_k5 WITH (security_barrier = true) AS
  SELECT day, paid_by_role, (paid_orders < 5) AS suppressed,
         CASE WHEN paid_orders < 5 THEN NULL ELSE paid_orders END AS paid_orders,
         CASE WHEN paid_orders < 5 THEN NULL ELSE gross_eur_cents END AS gross_eur_cents
    FROM tel.mv_dual_buyer_live;
CREATE OR REPLACE VIEW tel.v_hook_to_revenue_k5 WITH (security_barrier = true) AS
  SELECT week, utm_source, utm_campaign, (buyers < 5) AS suppressed,
         CASE WHEN buyers < 5 THEN NULL ELSE buyers END AS buyers,
         CASE WHEN buyers < 5 THEN NULL ELSE paid_orders END AS paid_orders,
         CASE WHEN buyers < 5 THEN NULL ELSE gross_eur_cents END AS gross_eur_cents
    FROM tel.mv_hook_to_revenue;
CREATE OR REPLACE VIEW fb.v_feedback_daily_k5 WITH (security_barrier = true) AS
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
COMMENT ON VIEW tel.v_funnel_step_daily_k5 IS NULL;
COMMENT ON VIEW tel.v_weekly_cohorts_k5 IS NULL;
COMMENT ON VIEW tel.v_hook_to_revenue_k5 IS NULL;
COMMENT ON VIEW tel.v_dual_buyer_live_k5 IS NULL;
-- S
DROP TRIGGER trg_sweep_watermark_guard ON ops.sweep_watermark;
DROP FUNCTION ops.guard_sweep_watermark();
DELETE FROM ops.sweep_watermark WHERE last_run_id = '00000000-0000-0000-0000-000000000000';
ALTER TABLE ops.sweep_watermark DROP CONSTRAINT chk_sw_order, DROP CONSTRAINT chk_sw_cursor, DROP COLUMN last_completed_at,
  DROP COLUMN pass_started_at, DROP COLUMN cursor_applicant_id, DROP COLUMN cursor_at;
GRANT INSERT ON ops.sweep_watermark TO app_core;
-- M2
DROP FUNCTION commerce.api_resolve_obligation(uuid, char, uuid, text, timestamptz, integer, text, text, text, text, boolean);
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
REVOKE ALL ON FUNCTION commerce.api_resolve_obligation(uuid, char, uuid, text, text, text, text, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION commerce.api_resolve_obligation(uuid, char, uuid, text, text, text, text, text, boolean) TO ops_api;
-- K, H-2
DROP TRIGGER trg_feature_flag_step_up ON ops.system_feature_flag;
DROP FUNCTION ops.guard_feature_flag_step_up();
DROP FUNCTION commerce.api_self_approve_manual_refund(uuid, uuid, char, text);
-- H-1: 0018's approve_refund_request, byte for byte (N1)
CREATE OR REPLACE FUNCTION commerce.approve_refund_request(p_request_id uuid, p_admin_user_id uuid, p_step_up_challenge_sha256 char(64))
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
DROP FUNCTION commerce.refund_approve_core(uuid, uuid, char, text, text);
ALTER TABLE commerce.refund_approval_request DROP CONSTRAINT refund_approval_request_approver_role_check;
ALTER TABLE commerce.refund_approval_request ADD CONSTRAINT refund_approval_request_approver_role_check
  CHECK (approver_role IS NULL OR approver_role = ANY (ARRAY['SUPER_ADMIN'::text, 'OPS_MANAGER'::text, 'FINANCE_ANALYST'::text]));
-- F-E, F-D, F-C, F-B
DROP VIEW vault.document_issue_facts_v, vault.document_checklist_facts_v;
REVOKE SELECT ON wiki.curator_request_outcome, wiki.human_edit_receipt, wiki.schema_candidate, wiki.node_revision,
  wiki.destination_country_rule, wiki.city_profile, wiki.origin_equivalency_rule, wiki.university, wiki.university_housing,
  wiki.program_season_spec, wiki.crawl_target, wiki.official_domain_allowlist, wiki.source_snapshot FROM ops_api;
DROP TRIGGER trg_application_zz_clock_updated_at ON apps.application;
DROP FUNCTION apps.bump_application_clock_updated_at();
DROP TRIGGER trg_sibling_override_step_up ON ops.sibling_card_override;
DROP FUNCTION ops.guard_sibling_card_override();
DROP TRIGGER trg_break_glass_guard ON ops.break_glass_grant;
DROP FUNCTION ops.guard_break_glass_grant();
-- W
DROP FUNCTION ops.consume_webauthn_challenge(char, text, uuid, bytea, bigint, bytea, bytea, bytea);
DROP TABLE ops.admin_webauthn_assertion;
DROP TRIGGER trg_webauthn_challenge_guard ON ops.admin_webauthn_challenge;
DROP FUNCTION ops.guard_webauthn_challenge();
-- the column ACL keeps its grant ORDER in pg_dump: wiki_writer's SELECT is re-granted AFTER ops_api's UPDATE, as in 0020's state
REVOKE SELECT (consumed_at) ON ops.admin_webauthn_challenge FROM wiki_writer;
GRANT UPDATE (consumed_at) ON ops.admin_webauthn_challenge TO ops_api;
GRANT SELECT (consumed_at) ON ops.admin_webauthn_challenge TO wiki_writer;
GRANT ALL ON FUNCTION ops.fn_advance_credential_counter(bytea, bigint) TO ops_api;
-- A': 0020's assertion verbatim
CREATE OR REPLACE FUNCTION ops.assert_step_up_in_tx(p_admin_id uuid, p_challenge_sha char(64), p_action text) RETURNS text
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
-- R
DROP FUNCTION ops.api_reset_role_permissions(uuid, char, bigint, text);
DROP FUNCTION ops.api_set_role_permission(uuid, char, text, text[], bigint, text);
DROP FUNCTION ops.revoke_break_glass_outside(text, text[]);
DROP FUNCTION ops.role_may(text, text);
DROP TABLE ops.role_permission_change;
DROP TABLE ops.role_permission;
DROP FUNCTION ops.guard_role_permission_shape();
DROP FUNCTION ops.canon_roles(text[]);
RESET ROLE;
