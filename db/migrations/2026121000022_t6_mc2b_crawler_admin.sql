-- migrate:up
-- T6 M-C2b: backoffice crawler, seed and allow-list controls (COMM-ARCH-T6-OPTION-B section 2, renumbered 0022) plus the C2-M-1 step-up wrapper of
-- econ.clear_breaker. 0001-0021 are FROZEN. Additive only: every object below is new or widens a CHECK, and the down restores the exact previous text.
--   1  wiki.official_domain_allowlist.active (soft disable; the matcher denies the MOST SPECIFIC matching host, `allowlist.ts` and the core URL validators)
--   2  wiki.crawl_target node binding (WF-19 runs from the database, no CLI flags) and the seed-count bound
--   3  apps.wiki_curator_request.kind, chk_wcr_node and wiki.human_edit_receipt.action widened by the four Option B kinds
--   4  wiki.crawl_run (single-flight partial unique indexes; the curator is the only writer; nobody holds DELETE)
--   5  the `crawler.paused` flag: the flag-key CHECK is relaxed ADDITIVELY (architect ruling CRAWLER-PAUSED-KEY, option a), the row is seeded, wiki_writer reads it
--   6  GRANT SELECT ON wiki.crawl_run TO ops_api (rev-2 UPSTREAM flag 1: the run list and the run summary of the target list)
--   7  econ.clear_breaker takes the step-up challenge and proves it in the transaction (reviewer C2-M-1)
SET LOCAL ROLE migrator;

-- 1. ------------------------------------------------------------------------------------------------------------------------------
ALTER TABLE wiki.official_domain_allowlist
  ADD COLUMN active boolean NOT NULL DEFAULT true,
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();

-- 2. ------------------------------------------------------------------------------------------------------------------------------
ALTER TABLE wiki.crawl_target
  ADD COLUMN bound_layer text NULL CHECK (bound_layer IS NULL OR bound_layer IN
    ('COUNTRY', 'CITY', 'ORIGIN_EQUIVALENCY', 'UNIVERSITY', 'HOUSING', 'PROGRAM_SPEC')),
  ADD COLUMN bound_node_key text NULL CHECK (bound_node_key IS NULL OR char_length(btrim(bound_node_key)) BETWEEN 1 AND 200),
  ADD COLUMN season text NULL CHECK (season IS NULL OR season ~ '^[0-9]{4}-(FALL|SPRING)$'),
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now(),
  ADD CONSTRAINT chk_crawl_target_binding CHECK ((bound_layer IS NULL) = (bound_node_key IS NULL)),
  ADD CONSTRAINT chk_crawl_target_seed_count CHECK (jsonb_array_length(seed_urls_json) BETWEEN 1 AND 20);

-- 3. ------------------------------------------------------------------------------------------------------------------------------
ALTER TABLE apps.wiki_curator_request DROP CONSTRAINT wiki_curator_request_kind_check;
ALTER TABLE apps.wiki_curator_request ADD CONSTRAINT wiki_curator_request_kind_check CHECK (kind IN
  ('QUARANTINE_URGENT', 'HUMAN_EDIT', 'UNQUARANTINE', 'SCHEMA_DECISION', 'DISPLAY_NAMES_EDIT',
   'ALLOWLIST_UPSERT', 'CRAWL_TARGET_UPSERT', 'CRAWL_RUN_TRIGGER', 'SEASONAL_BUILD_TRIGGER'));
ALTER TABLE apps.wiki_curator_request DROP CONSTRAINT chk_wcr_node;
ALTER TABLE apps.wiki_curator_request ADD CONSTRAINT chk_wcr_node CHECK (
  kind IN ('SCHEMA_DECISION', 'ALLOWLIST_UPSERT', 'CRAWL_TARGET_UPSERT', 'CRAWL_RUN_TRIGGER', 'SEASONAL_BUILD_TRIGGER')
  OR (layer IS NOT NULL AND node_key IS NOT NULL));
ALTER TABLE wiki.human_edit_receipt DROP CONSTRAINT human_edit_receipt_action_check;
ALTER TABLE wiki.human_edit_receipt ADD CONSTRAINT human_edit_receipt_action_check CHECK (action IN
  ('FIELD_EDIT', 'UNQUARANTINE', 'MANUAL_QUARANTINE', 'DISPLAY_NAMES', 'SCHEMA_DECISION',
   'ALLOWLIST_UPSERT', 'CRAWL_TARGET_UPSERT', 'CRAWL_RUN_TRIGGER', 'SEASONAL_BUILD_TRIGGER'));

-- 4. ------------------------------------------------------------------------------------------------------------------------------
CREATE TABLE wiki.crawl_run (
  id                    uuid        PRIMARY KEY,
  request_id            uuid        NULL UNIQUE,
  run_kind              text        NOT NULL CHECK (run_kind IN ('CRAWL_TARGET', 'SEASONAL_BUILD')),
  mode                  text        NOT NULL CHECK (mode IN ('CRAWL_ONLY', 'BASELINE_EXTRACT', 'DEEP_VERIFY', 'SEASONAL_BASELINE')),
  target_key            text        NULL,
  country_iso2          char(2)     NULL CHECK (country_iso2 IS NULL OR country_iso2 IN ('IT', 'DE', 'PL', 'HU', 'TR')),
  season                text        NULL CHECK (season IS NULL OR season ~ '^[0-9]{4}-(FALL|SPRING)$'),
  dbos_workflow_id      text        NULL UNIQUE,
  status                text        NOT NULL CHECK (status IN ('QUEUED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'PAUSED')),
  requested_by_admin_id uuid        NULL,
  fetched_count         integer     NOT NULL DEFAULT 0,
  snapshot_stored_count integer     NOT NULL DEFAULT 0,
  snapshot_error_count  integer     NOT NULL DEFAULT 0,
  not_fetched_count     integer     NOT NULL DEFAULT 0,
  blocked_proxy_count   integer     NOT NULL DEFAULT 0,
  targets_processed     integer     NOT NULL DEFAULT 0,
  targets_failed        integer     NOT NULL DEFAULT 0,
  cost_usd_micros       bigint      NOT NULL DEFAULT 0,
  error_code            text        NULL CHECK (error_code IS NULL OR error_code ~ '^[A-Z0-9_]{2,64}$'),
  summary_json          jsonb       NOT NULL DEFAULT '{}'::jsonb,
  started_at            timestamptz NULL,
  finished_at           timestamptz NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_crawl_run_active_target ON wiki.crawl_run (target_key)
  WHERE run_kind = 'CRAWL_TARGET' AND status IN ('QUEUED', 'RUNNING');
CREATE UNIQUE INDEX uq_crawl_run_active_seasonal ON wiki.crawl_run (season, coalesce(country_iso2::text, '__ALL__'))
  WHERE run_kind = 'SEASONAL_BUILD' AND status IN ('QUEUED', 'RUNNING');
GRANT SELECT ON wiki.crawl_run TO wiki_reader;
GRANT SELECT, INSERT, UPDATE ON wiki.crawl_run TO wiki_writer;
GRANT SELECT ON wiki.crawl_run TO ops_api;                       -- 6

-- 5. ------------------------------------------------------------------------------------------------------------------------------
-- 0017's CHECK `^[a-z][a-z0-9_]{2,63}$` cannot hold the dotted key `crawler.paused` that trigger K (0021) and FLAG_ACTION_BY_KEY already name.
ALTER TABLE ops.system_feature_flag DROP CONSTRAINT system_feature_flag_flag_key_check;
ALTER TABLE ops.system_feature_flag ADD CONSTRAINT system_feature_flag_flag_key_check
  CHECK (flag_key ~ '^[a-z][a-z0-9_]*([.][a-z][a-z0-9_]*)?$' AND char_length(flag_key) BETWEEN 3 AND 64);
INSERT INTO ops.system_feature_flag (flag_key) VALUES ('crawler.paused') ON CONFLICT DO NOTHING;
GRANT SELECT ON ops.system_feature_flag TO wiki_writer;          -- not granted in 0001-0021 [VERIFIED: schema.sql ACLs]

-- 7. ------------------------------------------------------------------------------------------------------------------------------
-- C2-M-1: the 0017 definer cleared RED breakers and wrote ops.system_feature_flag for any caller that held EXECUTE (ops_api), outside trigger K (it runs as
-- the migrator) and without an in-database proof. The new signature carries the challenge hash and PERFORMs the in-tx assertion first.
DROP FUNCTION econ.clear_breaker(text, uuid);
CREATE FUNCTION econ.clear_breaker(p_breaker text, p_admin_user_id uuid, p_challenge_sha char(64)) RETURNS void
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, econ, ops, pg_temp AS $$
DECLARE v_from text;
BEGIN
  -- C2M1-GATE
  PERFORM ops.assert_step_up_in_tx(p_admin_user_id, p_challenge_sha, 'BREAKER_CLEAR');
  -- /C2M1-GATE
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
REVOKE ALL ON FUNCTION econ.clear_breaker(text, uuid, char) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION econ.clear_breaker(text, uuid, char) TO ops_api;
RESET ROLE;

-- migrate:down
SET LOCAL ROLE migrator;
DO $$ BEGIN   -- down guards (G2): never lose a run, an append-only receipt, a deactivated host or a node binding the restored schema cannot hold
  IF EXISTS (SELECT 1 FROM wiki.crawl_run) THEN RAISE EXCEPTION '0022_DOWN_BLOCKED_CRAWL_RUNS'; END IF;
  IF EXISTS (SELECT 1 FROM apps.wiki_curator_request WHERE kind IN
       ('ALLOWLIST_UPSERT', 'CRAWL_TARGET_UPSERT', 'CRAWL_RUN_TRIGGER', 'SEASONAL_BUILD_TRIGGER')) THEN
    RAISE EXCEPTION '0022_DOWN_BLOCKED_OPTION_B_REQUESTS'; END IF;
  IF EXISTS (SELECT 1 FROM wiki.human_edit_receipt WHERE action IN
       ('ALLOWLIST_UPSERT', 'CRAWL_TARGET_UPSERT', 'CRAWL_RUN_TRIGGER', 'SEASONAL_BUILD_TRIGGER')) THEN
    RAISE EXCEPTION '0022_DOWN_BLOCKED_OPTION_B_RECEIPTS'; END IF;
  IF EXISTS (SELECT 1 FROM wiki.official_domain_allowlist WHERE NOT active) THEN
    RAISE EXCEPTION '0022_DOWN_BLOCKED_DEACTIVATED_HOSTS'; END IF;     -- dropping `active` would silently re-allow a denied host
  IF EXISTS (SELECT 1 FROM wiki.crawl_target WHERE bound_layer IS NOT NULL OR season IS NOT NULL) THEN
    RAISE EXCEPTION '0022_DOWN_BLOCKED_BOUND_CRAWL_TARGETS'; END IF;
END $$;
-- 7
DROP FUNCTION econ.clear_breaker(text, uuid, char);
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
REVOKE ALL ON FUNCTION econ.clear_breaker(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION econ.clear_breaker(text, uuid) TO ops_api;
-- 5 (the grant is new in 0022: wiki_writer held nothing on the table before)
REVOKE SELECT ON ops.system_feature_flag FROM wiki_writer;
DELETE FROM ops.system_feature_flag WHERE flag_key = 'crawler.paused';
ALTER TABLE ops.system_feature_flag DROP CONSTRAINT system_feature_flag_flag_key_check;
ALTER TABLE ops.system_feature_flag ADD CONSTRAINT system_feature_flag_flag_key_check CHECK (flag_key ~ '^[a-z][a-z0-9_]{2,63}$');
-- 4 and 6 (the table goes with its grants and indexes)
DROP TABLE wiki.crawl_run;
-- 3
ALTER TABLE wiki.human_edit_receipt DROP CONSTRAINT human_edit_receipt_action_check;
ALTER TABLE wiki.human_edit_receipt ADD CONSTRAINT human_edit_receipt_action_check CHECK (action IN
  ('FIELD_EDIT', 'UNQUARANTINE', 'MANUAL_QUARANTINE', 'DISPLAY_NAMES', 'SCHEMA_DECISION'));
ALTER TABLE apps.wiki_curator_request DROP CONSTRAINT chk_wcr_node;
ALTER TABLE apps.wiki_curator_request ADD CONSTRAINT chk_wcr_node CHECK (kind = 'SCHEMA_DECISION' OR (layer IS NOT NULL AND node_key IS NOT NULL));
ALTER TABLE apps.wiki_curator_request DROP CONSTRAINT wiki_curator_request_kind_check;
ALTER TABLE apps.wiki_curator_request ADD CONSTRAINT wiki_curator_request_kind_check CHECK (kind IN
  ('QUARANTINE_URGENT', 'HUMAN_EDIT', 'UNQUARANTINE', 'SCHEMA_DECISION', 'DISPLAY_NAMES_EDIT'));
-- 2 and 1
ALTER TABLE wiki.crawl_target DROP CONSTRAINT chk_crawl_target_binding, DROP CONSTRAINT chk_crawl_target_seed_count,
  DROP COLUMN bound_layer, DROP COLUMN bound_node_key, DROP COLUMN season, DROP COLUMN updated_at;
ALTER TABLE wiki.official_domain_allowlist DROP COLUMN active, DROP COLUMN updated_at;
RESET ROLE;
