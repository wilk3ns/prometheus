-- migrate:up
-- T8 P8a (ENG-T8 ADR-S-T8-12 / F-8 / A1 M-9, "N-4"). 0001-0035 are FROZEN. The Wiki's rolling 24 h spend gate counts what was BOOKED, not only what was reserved.
--   Before: SUM(call_budget.reserved_usd). That column is reconciled to actual spend but CLAMPED at the call's cap (kysely-econ-ledger.ts settleIn), so a call that overspent was invisible.
--   Now, per call key of the window: GREATEST(reserved, booked), where booked = SUM of ALL ledger rows of the key (a hedge that lost is booked as a RESERVATION row and is a cost the call incurred;
--   ignoring it when a MEASURED row exists would hide it), plus the ledger rows of the Wiki subsystems that have NO budget row at all (a row with a NULL key counts too).
--   Never `reserved + booked`: reserved is already reconciled to actual, so adding the ledger on top would count the same dollar twice.
-- A ledger row is also counted when its key has a budget row that the budgeted arm does NOT take (older than the window, or another family): every dollar of the window is in exactly one arm.
-- Parallel overshoot: the gate is advisory, so concurrent runs can pass it together; the bound is the admitted runs times their per-call cap (architect ruling M-7: 1.03 USD).
-- ops.raise_ticket_once (reviewer H-4): a page for a FACT that never goes away within its window (a call's booked cost only grows) is raised once per key, ever, whatever the status of the earlier ticket.
-- The cap, the reasons (SCALE_PAUSED, WIKI_SPEND_CAP, OPEN) and the EXECUTE grant (wiki_writer) are unchanged: CREATE OR REPLACE keeps the ACL.
SET LOCAL ROLE migrator;

-- the booked side reads exactly the Wiki's two subsystems inside the window: the partial index is that predicate
CREATE INDEX ix_ai_usage_ledger_wiki_recent ON econ.ai_usage_ledger (created_at) WHERE subsystem IN ('WIKI_BASELINE', 'WIKI_DEEP_VERIFY');

CREATE OR REPLACE FUNCTION econ.wiki_spend_gate() RETURNS TABLE (open boolean, reason text, spent_usd numeric(12,6), cap_usd numeric(12,6))
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, econ, ops, pg_temp AS $$
DECLARE c_cap CONSTANT numeric(12,6) := 100.000000; v_state text; v_flag boolean; v_spent numeric(12,6);
BEGIN
  SELECT b.state INTO v_state FROM econ.breaker_state b WHERE b.breaker_id = 'CB-06';
  SELECT f.enabled INTO v_flag FROM ops.system_feature_flag f WHERE f.flag_key = 'scale_pause';
  WITH booked AS (
    SELECT l.call_key, pg_catalog.sum(l.estimated_cost_usd) AS usd
      FROM econ.ai_usage_ledger l
     WHERE l.subsystem IN ('WIKI_BASELINE', 'WIKI_DEEP_VERIFY') AND l.created_at > pg_catalog.now() - interval '24 hours'
     GROUP BY l.call_key),
  budgeted AS (
    SELECT greatest(cb.reserved_usd, coalesce(bk.usd, 0)) AS usd
      FROM econ.call_budget cb LEFT JOIN booked bk ON bk.call_key = cb.call_key
     WHERE cb.created_at > pg_catalog.now() - interval '24 hours'
       AND (pg_catalog.starts_with(cb.call_key, 'baseline:') OR pg_catalog.starts_with(cb.call_key, 'verify:')))
  SELECT coalesce((SELECT pg_catalog.sum(b.usd) FROM budgeted b), 0)
       + coalesce((SELECT pg_catalog.sum(bk.usd) FROM booked bk
                               WHERE bk.call_key IS NULL OR NOT EXISTS (SELECT 1 FROM econ.call_budget cb WHERE cb.call_key = bk.call_key
                                 AND cb.created_at > pg_catalog.now() - interval '24 hours'
                                 AND (pg_catalog.starts_with(cb.call_key, 'baseline:') OR pg_catalog.starts_with(cb.call_key, 'verify:')))), 0)
    INTO v_spent;
  IF v_state IS NULL OR v_state = 'RED' OR v_flag IS NULL OR v_flag THEN
    RETURN QUERY SELECT false, 'SCALE_PAUSED'::text, v_spent, c_cap; RETURN; END IF;
  IF v_spent >= c_cap THEN RETURN QUERY SELECT false, 'WIKI_SPEND_CAP'::text, v_spent, c_cap; RETURN; END IF;
  RETURN QUERY SELECT true, 'OPEN'::text, v_spent, c_cap;
END $$;

CREATE INDEX ix_ops_ticket_dedupe_any ON ops.discrepancy_ticket (dedupe_key);
CREATE FUNCTION ops.raise_ticket_once(p_id uuid, p_priority text, p_category text, p_dedupe_key text, p_summary jsonb) RETURNS uuid
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ticket-once:' || p_dedupe_key, 0));
  IF EXISTS (SELECT 1 FROM ops.discrepancy_ticket t WHERE t.dedupe_key = p_dedupe_key) THEN RETURN NULL; END IF;
  RETURN ops.raise_ticket(p_id, p_priority, p_category, p_dedupe_key, NULL, NULL, NULL, NULL, p_summary, false);
END $$;
REVOKE ALL ON FUNCTION ops.raise_ticket_once(uuid, text, text, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ops.raise_ticket_once(uuid, text, text, text, jsonb) TO app_core;
RESET ROLE;

-- migrate:down
SET LOCAL ROLE migrator;
CREATE OR REPLACE FUNCTION econ.wiki_spend_gate() RETURNS TABLE (open boolean, reason text, spent_usd numeric(12,6), cap_usd numeric(12,6))
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, econ, ops, pg_temp AS $$
DECLARE c_cap CONSTANT numeric(12,6) := 100.000000; v_state text; v_flag boolean; v_spent numeric(12,6);
BEGIN
  SELECT b.state INTO v_state FROM econ.breaker_state b WHERE b.breaker_id = 'CB-06';
  SELECT f.enabled INTO v_flag FROM ops.system_feature_flag f WHERE f.flag_key = 'scale_pause';
  SELECT coalesce(sum(cb.reserved_usd), 0) INTO v_spent FROM econ.call_budget cb
   WHERE cb.created_at > pg_catalog.now() - interval '24 hours'
     AND (pg_catalog.starts_with(cb.call_key, 'baseline:') OR pg_catalog.starts_with(cb.call_key, 'verify:'));
  IF v_state IS NULL OR v_state = 'RED' OR v_flag IS NULL OR v_flag THEN
    RETURN QUERY SELECT false, 'SCALE_PAUSED'::text, v_spent, c_cap; RETURN; END IF;
  IF v_spent >= c_cap THEN RETURN QUERY SELECT false, 'WIKI_SPEND_CAP'::text, v_spent, c_cap; RETURN; END IF;
  RETURN QUERY SELECT true, 'OPEN'::text, v_spent, c_cap;
END $$;
DROP FUNCTION ops.raise_ticket_once(uuid, text, text, text, jsonb);
DROP INDEX ops.ix_ops_ticket_dedupe_any;
DROP INDEX econ.ix_ai_usage_ledger_wiki_recent;
RESET ROLE;
