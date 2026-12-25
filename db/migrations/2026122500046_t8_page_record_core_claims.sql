-- migrate:up
SET LOCAL ROLE migrator;
-- T8 P17.1 (ARCHITECT-P17-SPEC sections 3 and 4). 0001-0045 are FROZEN; this only adds. What guards paging and the scheduled jobs of the core lives where the ops-api login can neither write nor lock it, and
-- no longer in the Valkey it shares.
--   1  ops.ticket_page_sent: the page of a ticket, claimed and sent. ops.ticket_mark_alerted records it first; the stamp on the ticket, whose row the login may hold, is best effort and waits for nobody.
--   2  ops.core_job_claim: which scheduled job ran, and until when no replica runs it again.
--   3  ops.terminate_ops_session: ends a session of the ops-api login that holds a lock (the watchdog of P17.2 calls it).
-- Deploy 0046 before the new core; the older core works on it. On a rollback the core goes back first, then this.

-- 1. ---------------------------------------------------------------------------------------------------------------------------
-- No foreign key: its check would lock the ticket row, and the login may hold that row.
CREATE TABLE ops.ticket_page_sent (
  ticket_id uuid PRIMARY KEY,
  claimed_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz
);
REVOKE ALL ON ops.ticket_page_sent FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON ops.ticket_page_sent TO app_core;

CREATE OR REPLACE FUNCTION ops.ticket_mark_alerted(p_ids uuid[]) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'ops', 'pg_temp'
    SET lock_timeout TO '1s'
    AS $$
DECLARE v_n integer;
BEGIN
  INSERT INTO ops.ticket_page_sent AS p (ticket_id, sent_at)
  SELECT DISTINCT i, now() FROM unnest(p_ids) AS i WHERE i IS NOT NULL
  ON CONFLICT (ticket_id) DO UPDATE SET sent_at = coalesce(p.sent_at, now());
  GET DIAGNOSTICS v_n = ROW_COUNT;
  BEGIN
    -- a ticket whose row somebody holds is skipped: waiting for it, lock after lock, would end in the statement timeout, which takes the record above with it
    UPDATE ops.discrepancy_ticket t SET tg_alert_sent_at = coalesce(t.tg_alert_sent_at, now()), updated_at = now()
     WHERE t.id IN (SELECT s.id FROM ops.discrepancy_ticket s WHERE s.id = ANY (p_ids) ORDER BY s.id FOR UPDATE SKIP LOCKED);
  EXCEPTION WHEN lock_not_available THEN
    NULL;    -- only a lock taken inside a trigger can still wait: the record above stands
  END;
  RETURN v_n;
END $$;

-- 2. ---------------------------------------------------------------------------------------------------------------------------
CREATE TABLE ops.core_job_claim (
  job text PRIMARY KEY CHECK (job ~ '^[a-z0-9:_-]{1,64}$'),
  claimed_until timestamptz NOT NULL,
  claimed_at timestamptz NOT NULL
);
REVOKE ALL ON ops.core_job_claim FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON ops.core_job_claim TO app_core;

-- 3. ---------------------------------------------------------------------------------------------------------------------------
-- Owned by the role of 0041 that can signal a backend and do nothing else; it may create in ops for this statement only.
GRANT USAGE, CREATE ON SCHEMA ops TO ops_l0_watchdog;
RESET ROLE;
GRANT ops_l0_watchdog TO CURRENT_USER;
SET LOCAL ROLE ops_l0_watchdog;
-- false: the pid is not a session of the login in this database that holds a lock now. Every running transaction holds the lock on its own virtual id, which blocks nobody: that one alone does not count.
CREATE FUNCTION ops.terminate_ops_session(p_pid integer) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_stat_activity a JOIN pg_locks l ON l.pid = a.pid
                  WHERE a.pid = p_pid AND a.usename = 'ops_api_server' AND a.datname = current_database()
                    AND l.granted AND l.locktype <> 'virtualxid') THEN
    RETURN false; END IF;
  RETURN pg_terminate_backend(p_pid);
END $$;
REVOKE ALL ON FUNCTION ops.terminate_ops_session(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ops.terminate_ops_session(integer) TO app_core;
RESET ROLE;
SET LOCAL ROLE migrator;
REVOKE ALL ON SCHEMA ops FROM ops_l0_watchdog;
RESET ROLE;
REVOKE ops_l0_watchdog FROM CURRENT_USER;

-- migrate:down
SET LOCAL ROLE migrator;

-- a page that went out while the login held its ticket is recorded only in the table dropped below: the older core sends it again
DO $repaged$
DECLARE v_again bigint;
BEGIN
  SELECT count(*) INTO v_again FROM ops.ticket_page_sent p JOIN ops.discrepancy_ticket t ON t.id = p.ticket_id
   WHERE p.sent_at IS NOT NULL AND t.tg_alert_sent_at IS NULL;
  RAISE WARNING 'SECURITY_DOWNGRADE: 0046 down forgets % sent pages, which go out again', v_again;
END $repaged$;

DROP FUNCTION ops.terminate_ops_session(integer);   -- by the owner of the schema; the role itself is cluster-wide and stays
DROP TABLE ops.core_job_claim;

CREATE OR REPLACE FUNCTION ops.ticket_mark_alerted(p_ids uuid[]) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'ops', 'pg_temp'
    SET lock_timeout TO '1s'
    AS $$
DECLARE v_n integer;
BEGIN
  UPDATE ops.discrepancy_ticket SET tg_alert_sent_at = coalesce(tg_alert_sent_at, now()), updated_at = now()
   WHERE id = ANY (p_ids);
  GET DIAGNOSTICS v_n = ROW_COUNT; RETURN v_n;
END $$;
DROP TABLE ops.ticket_page_sent;
RESET ROLE;
