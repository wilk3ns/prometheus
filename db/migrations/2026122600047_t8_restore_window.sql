-- migrate:up
SET LOCAL ROLE migrator;
-- T8 P17.3 (ARCHITECT-P17-SPEC section 3, ARCHITECT-P17-2-RULING). 0001-0046 are FROZEN.
--   1  compliance.restore_window: a restore is under way or waits for its confirmation. Only the administrator opens one; only while one is open may the core write the erasure ledger with an instant of its own. ops.restore_state() says so to every process that serves the database.
--   2  ops.terminate_ops_l0_holder (0041) goes: the watchdog of P17.2 calls ops.terminate_ops_session (0046) and nothing calls the older one.
-- Deploy the core of P17.2 or later before 0047. On a rollback the core goes back first, then this.

-- 1. ---------------------------------------------------------------------------------------------------------------------------
CREATE TABLE compliance.restore_window (
  opened_at timestamptz PRIMARY KEY DEFAULT now(),
  backup_created_at timestamptz NOT NULL,
  replayed_at timestamptz,
  confirmed_at timestamptz,
  CONSTRAINT chk_restore_window_backup_first CHECK (backup_created_at <= opened_at),
  CONSTRAINT chk_restore_window_confirmed_after_replay CHECK (confirmed_at IS NULL OR replayed_at IS NOT NULL)
);
CREATE UNIQUE INDEX uq_restore_window_open ON compliance.restore_window ((true)) WHERE replayed_at IS NULL;
REVOKE ALL ON compliance.restore_window FROM PUBLIC;
GRANT SELECT ON compliance.restore_window TO app_core;

-- the share lock keeps the window open until the caller commits
CREATE FUNCTION compliance.assert_restore_window_open() RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  PERFORM 1 FROM compliance.restore_window WHERE replayed_at IS NULL FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'RESTORE_WINDOW_CLOSED' USING ERRCODE = '42501'; END IF;
END $$;
REVOKE ALL ON FUNCTION compliance.assert_restore_window_open() FROM PUBLIC;

CREATE FUNCTION compliance.restore_seed_account(p_applicant_id uuid, p_erased_at timestamptz) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  PERFORM compliance.assert_restore_window_open();
  IF p_erased_at > pg_catalog.now() THEN RAISE EXCEPTION 'RESTORE_ERASED_AT_INVALID' USING ERRCODE = '22023'; END IF;
  INSERT INTO compliance.erasure_ledger (kind, subject_id, erased_at) VALUES ('ACCOUNT', p_applicant_id, p_erased_at) ON CONFLICT DO NOTHING;
END $$;
REVOKE ALL ON FUNCTION compliance.restore_seed_account(uuid, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION compliance.restore_seed_account(uuid, timestamptz) TO app_core;

-- The ledger is append-only: the row the withdrawal has just written is replaced through the gate the purge uses, closed again at once.
CREATE FUNCTION compliance.restore_redate_art9(p_document_id uuid, p_erased_at timestamptz) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  PERFORM compliance.assert_restore_window_open();
  IF p_erased_at > pg_catalog.now() THEN RAISE EXCEPTION 'RESTORE_ERASED_AT_INVALID' USING ERRCODE = '22023'; END IF;
  PERFORM pg_catalog.set_config('prometheus.erasure_ledger_purge', 'on', true);
  DELETE FROM compliance.erasure_ledger WHERE kind = 'ART9_DOCUMENT' AND subject_id = p_document_id;
  PERFORM pg_catalog.set_config('prometheus.erasure_ledger_purge', 'off', true);
  INSERT INTO compliance.erasure_ledger (kind, subject_id, erased_at) VALUES ('ART9_DOCUMENT', p_document_id, p_erased_at);
END $$;
REVOKE ALL ON FUNCTION compliance.restore_redate_art9(uuid, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION compliance.restore_redate_art9(uuid, timestamptz) TO app_core;

CREATE FUNCTION compliance.restore_window_replayed() RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  PERFORM compliance.assert_restore_window_open();
  UPDATE compliance.restore_window SET replayed_at = pg_catalog.now() WHERE replayed_at IS NULL;
END $$;
REVOKE ALL ON FUNCTION compliance.restore_window_replayed() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION compliance.restore_window_replayed() TO app_core;

-- The daily export reads the ledger; no role holds a privilege on the table itself (0036).
CREATE FUNCTION compliance.read_erasure_ledger() RETURNS TABLE (kind text, subject_id uuid, erased_at timestamptz)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT l.kind, l.subject_id, l.erased_at FROM compliance.erasure_ledger l ORDER BY l.erased_at, l.kind, l.subject_id;
$$;
REVOKE ALL ON FUNCTION compliance.read_erasure_ledger() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION compliance.read_erasure_ledger() TO app_core;

-- What every process that reads ops.deployment_marker asks before it serves. It lives in ops because the curator has no USAGE on compliance, and is for exactly the readers of the marker.
CREATE FUNCTION ops.restore_state() RETURNS text
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT CASE WHEN bool_or(w.replayed_at IS NULL) THEN 'REPLAY_PENDING'
              WHEN bool_or(w.confirmed_at IS NULL) THEN 'AWAITING_CONFIRMATION'
              ELSE 'NONE' END
    FROM compliance.restore_window w;
$$;
REVOKE ALL ON FUNCTION ops.restore_state() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ops.restore_state() TO app_core, ops_api, wiki_writer;

-- 2. ---------------------------------------------------------------------------------------------------------------------------
DROP FUNCTION ops.terminate_ops_l0_holder(integer);   -- by the owner of the schema
RESET ROLE;

-- migrate:down
SET LOCAL ROLE migrator;

DO $open$
BEGIN
  IF EXISTS (SELECT 1 FROM compliance.restore_window WHERE replayed_at IS NULL OR confirmed_at IS NULL) THEN
    RAISE EXCEPTION 'DOWN_0047_RESTORE_IN_PROGRESS'; END IF;
END $open$;

-- 2. ops.terminate_ops_l0_holder exactly as 0041 made it
GRANT USAGE, CREATE ON SCHEMA ops TO ops_l0_watchdog;
RESET ROLE;
GRANT ops_l0_watchdog TO CURRENT_USER;
SET LOCAL ROLE ops_l0_watchdog;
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
SET LOCAL ROLE migrator;

-- 1.
DROP FUNCTION ops.restore_state();
DROP FUNCTION compliance.read_erasure_ledger();
DROP FUNCTION compliance.restore_window_replayed();
DROP FUNCTION compliance.restore_redate_art9(uuid, timestamptz);
DROP FUNCTION compliance.restore_seed_account(uuid, timestamptz);
DROP FUNCTION compliance.assert_restore_window_open();
DROP TABLE compliance.restore_window;
RESET ROLE;
