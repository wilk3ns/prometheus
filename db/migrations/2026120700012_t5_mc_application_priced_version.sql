-- migrate:up
-- ENG-T5 M-C carry (TECH_CONSULT-13 Q1). Migrations 0001-0011 are frozen; this one only adds.
--
-- The profile version an application was matched and charged at, and WHEN, live on the application itself. The order-level
-- `priced_inputs_json.matched_profile_version` was wrong for swaps: a free swap creates its application on the ORIGIN order,
-- whose version and created_at predate the swap. Both columns are set together or not at all; NULL = a legacy row WF-02
-- cannot judge (OPS_PRICED_VERSION_MISSING), never a self-comparison.
SET LOCAL ROLE migrator;

ALTER TABLE apps.application
  ADD COLUMN priced_profile_version integer,
  ADD COLUMN priced_at              timestamptz,
  ADD CONSTRAINT chk_application_priced_pair CHECK ((priced_profile_version IS NULL) = (priced_at IS NULL));

-- backfill: what the order carried when the application was created (exact for CART and SWAP_DELTA applications; a free swap
-- created before this migration inherits its origin order's values, the best that history holds)
UPDATE apps.application a
   SET priced_profile_version = (o.priced_inputs_json ->> 'matched_profile_version')::integer,
       priced_at              = o.created_at
  FROM commerce."order" o
 WHERE o.id = a.order_id
   AND o.priced_inputs_json ->> 'matched_profile_version' ~ '^[0-9]{1,9}$';

RESET ROLE;

-- migrate:down
-- Refuses a rollback that would lose a value the order cannot give back (a free swap's own version / time).
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM apps.application a
      LEFT JOIN commerce."order" o ON o.id = a.order_id
     WHERE a.priced_profile_version IS NOT NULL
       AND (o.id IS NULL
            OR (o.priced_inputs_json ->> 'matched_profile_version')::integer IS DISTINCT FROM a.priced_profile_version
            OR o.created_at IS DISTINCT FROM a.priced_at)
  ) THEN
    RAISE EXCEPTION 'MIGRATION_0012_DOWN_UNSAFE_DATA_PRESENT' USING ERRCODE = '23514';
  END IF;
END $$;

SET LOCAL ROLE migrator;

ALTER TABLE apps.application
  DROP CONSTRAINT IF EXISTS chk_application_priced_pair,
  DROP COLUMN IF EXISTS priced_at,
  DROP COLUMN IF EXISTS priced_profile_version;

RESET ROLE;
