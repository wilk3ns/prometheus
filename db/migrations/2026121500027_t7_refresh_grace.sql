-- migrate:up
-- T7 M-P / ADR-S-T7-24 refresh grace. 0001-0026 are FROZEN. Additive.
--   identity.auth_session gets replaced_at (when a token was replaced: the grace clock) and grace_used_at (a predecessor spends its single grace once).
--   The reason GRACE_SUPERSEDED is a revoke_reason of the superseded head (revoke_reason is free text: no constraint to widen).
--   (Price sets and campaigns, ADR-S-T7-23 / 23a, are 0028: this one is published first because the browser's reload journey needs the grace.)
SET LOCAL ROLE migrator;

-- Rows replaced before this migration keep replaced_at NULL: a token with no replacement instant is never grace-eligible.
ALTER TABLE identity.auth_session ADD COLUMN replaced_at timestamptz NULL;
ALTER TABLE identity.auth_session ADD COLUMN grace_used_at timestamptz NULL;
CREATE INDEX idx_auth_session_family_grace ON identity.auth_session (family_id, grace_used_at) WHERE grace_used_at IS NOT NULL;

RESET ROLE;

-- migrate:down
SET LOCAL ROLE migrator;
DROP INDEX identity.idx_auth_session_family_grace;
ALTER TABLE identity.auth_session DROP COLUMN grace_used_at;
ALTER TABLE identity.auth_session DROP COLUMN replaced_at;
RESET ROLE;
