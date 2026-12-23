-- migrate:up
-- T8 P13 (ENG-T8 ADR-S-T8-13; ARCHITECT-P12-CONTRACT-RULING C-4). 0001-0038 are FROZEN; this only adds.
--   1  tel.product_experiment: status HALTED with its instant, reason and measured facts. A halt is final: a restart is a new experiment key.
--   2  tel.experiment_health / tel.experiment_auto_halt: the two definers WF-15 runs as app_core (which reads no behaviour event and updates no experiment by itself).
--   3  commerce.price_campaign: chk_pc_beta_label, the Founding Beta label belongs to the seeded campaign and to nothing else. Refused while a row breaks it, naming the rows.
-- N-1: the old core never writes HALTED or the halt columns and lists its columns by name; an old ops-api that patches a halted experiment is refused by chk_experiment_halted; the old application
-- already refuses the label for a proposal (BETA_TERMS_FIXED), so the constraint refuses nothing it writes.
SET LOCAL ROLE migrator;

-- 1. ------------------------------------------------------------------------------------------------------------------------------
ALTER TABLE tel.product_experiment
  DROP CONSTRAINT product_experiment_status_check,
  ADD CONSTRAINT product_experiment_status_check CHECK (status IN ('DRAFT', 'RUNNING', 'STOPPED', 'HALTED')),
  ADD COLUMN halted_at   timestamptz,
  ADD COLUMN halt_reason text,
  ADD COLUMN halt_stats  jsonb,
  ADD CONSTRAINT chk_experiment_halt_reason CHECK (halt_reason IN ('SRM', 'ABANDONMENT', 'BREAKER')),
  ADD CONSTRAINT chk_experiment_halt_stats CHECK (jsonb_typeof(halt_stats) = 'object' AND octet_length(halt_stats::text) <= 2048),
  -- both directions: HALTED needs its facts, and a row with halt facts stays HALTED (ops_api may update the status, never the halt columns, so it can neither set nor leave the state)
  ADD CONSTRAINT chk_experiment_halted CHECK (
    (status = 'HALTED') = (halted_at IS NOT NULL)
    AND (status = 'HALTED') = (halt_reason IS NOT NULL)
    AND (status = 'HALTED') = (halt_stats IS NOT NULL));

-- 2. ------------------------------------------------------------------------------------------------------------------------------
-- Per variant, in the experiment's own order: the assigned subjects, those assigned more than 30 minutes ago (`matured`) and, of these, the ones without a later CLIENT event of the same subject
-- (a SESSION subject: that session; an APPLICANT subject: any session stitched to them). A variant nobody was assigned to is a row of zeros: that IS a sample ratio mismatch.
CREATE FUNCTION tel.experiment_health(p_key text) RETURNS TABLE (variant text, subjects integer, matured integer, abandoned integer)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT v.variant,
         count(a.subject_key)::integer,
         (count(a.subject_key) FILTER (WHERE a.assigned_at < now() - INTERVAL '30 minutes'))::integer,
         (count(a.subject_key) FILTER (WHERE a.assigned_at < now() - INTERVAL '30 minutes' AND NOT EXISTS (
            SELECT 1 FROM tel.user_behavior_event e
             WHERE e.authority = 'CLIENT' AND e.occurred_at > a.assigned_at
               AND ((a.subject_kind = 'SESSION' AND e.session_id = a.subject_key)
                 OR (a.subject_kind = 'APPLICANT' AND e.applicant_id = a.subject_key)))))::integer
    FROM tel.product_experiment x
   CROSS JOIN LATERAL jsonb_array_elements_text(x.variants_json) WITH ORDINALITY AS v(variant, ord)
    LEFT JOIN tel.experiment_assignment a ON a.experiment_key = x.experiment_key AND a.variant = v.variant
   WHERE x.experiment_key = p_key
   GROUP BY v.variant, v.ord
   ORDER BY v.ord $$;

-- RUNNING -> HALTED, once: false when the experiment is not RUNNING any more (stopped by ops, or halted by another replica).
CREATE FUNCTION tel.experiment_auto_halt(p_key text, p_reason text, p_stats jsonb) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  UPDATE tel.product_experiment
     SET status = 'HALTED', halted_at = now(), halt_reason = p_reason, halt_stats = p_stats
   WHERE experiment_key = p_key AND status = 'RUNNING';
  RETURN FOUND;
END $$;

REVOKE ALL ON FUNCTION tel.experiment_health(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION tel.experiment_auto_halt(text, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION tel.experiment_health(text) TO app_core;
GRANT EXECUTE ON FUNCTION tel.experiment_auto_halt(text, text, jsonb) TO app_core;

-- 3. ------------------------------------------------------------------------------------------------------------------------------
DO $pre$
DECLARE
  v_count integer;
  v_ids   text;
BEGIN
  SELECT count(*), pg_catalog.string_agg(c.id::text, ',' ORDER BY c.id) INTO v_count, v_ids
    FROM commerce.price_campaign c
   WHERE (c.label_key = 'campaign.founding_beta') <> (c.source = 'SEED');
  IF v_count > 0 THEN
    RAISE EXCEPTION 'CAMPAIGN_BETA_LABEL_MISUSED: % campaign(s) carry the Founding Beta label without being the seed, or the reverse; relabel them first: %', v_count, v_ids USING ERRCODE = '23514';
  END IF;
END $pre$;

ALTER TABLE commerce.price_campaign
  ADD CONSTRAINT chk_pc_beta_label CHECK ((label_key = 'campaign.founding_beta') = (source = 'SEED'));

RESET ROLE;

-- migrate:down
SET LOCAL ROLE migrator;
DO $pre$
BEGIN
  IF EXISTS (SELECT 1 FROM tel.product_experiment WHERE status = 'HALTED') THEN
    RAISE EXCEPTION 'DOWN_0039_HALTED_EXPERIMENTS: a halted experiment has no state in the older schema' USING ERRCODE = '55000';
  END IF;
END $pre$;
ALTER TABLE commerce.price_campaign DROP CONSTRAINT chk_pc_beta_label;
DROP FUNCTION tel.experiment_auto_halt(text, text, jsonb);
DROP FUNCTION tel.experiment_health(text);
ALTER TABLE tel.product_experiment
  DROP CONSTRAINT chk_experiment_halted,
  DROP CONSTRAINT chk_experiment_halt_stats,
  DROP CONSTRAINT chk_experiment_halt_reason,
  DROP COLUMN halt_stats,
  DROP COLUMN halt_reason,
  DROP COLUMN halted_at,
  DROP CONSTRAINT product_experiment_status_check,
  ADD CONSTRAINT product_experiment_status_check CHECK (status IN ('DRAFT', 'RUNNING', 'STOPPED'));
RESET ROLE;
