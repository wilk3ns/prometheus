import { adminSql } from '@prometheus/db/testing';
import { asMigrator } from './migrator-sql.js';

/**
 * R1 HIGH-3: the integration files share ONE database and run in name order, so a file that leaves a circuit breaker tripped (or a feature flag flipped, or a price set scheduled) changes what the next
 * file finds. `t6-mc2b-routes.it.ts` left CB-03, CB-04 and CB-05 on RED and `t7-m01-cb04-paid-flag.it.ts`, which expects CB-04 GREEN, failed in every full run.
 * `it-global-state-guard.ts` (a setup file of the `it` project) reads the DEPARTURES from the clean state before and after each file and fails the file that added one. A file that
 * repairs an earlier departure is not blamed for it.
 *
 * The clean state is what a freshly migrated database holds: every breaker GREEN, every feature flag (kill switches are flags) disabled with source SEED, every capability of the role permission
 * table held by its default roles, no price set scheduled except the seeded catalogue (a set a file schedules prices every later checkout), and no campaign but the Founding Beta seed, as migrated, scheduled or waiting. A run asserts it at its start (`it-global-setup.mjs`).
 */
export type Departure = string;

const rows = (statement: string): string[] => {
  const text = adminSql(statement);
  return text === '' ? [] : text.split('\n');
};

export function readDepartures(): Departure[] {
  return [
    ...rows(
      "SELECT 'breaker ' || breaker_id || ' is ' || state FROM econ.breaker_state WHERE state <> 'GREEN' ORDER BY breaker_id",
    ),
    ...rows(
      "SELECT 'flag ' || flag_key || ' is enabled=' || enabled::text || ' source=' || source FROM ops.system_feature_flag WHERE enabled OR source <> 'SEED' ORDER BY flag_key",
    ),
    // a capability whose roles are not its defaults (a permission change a file did not undo); the version only ever rises and is no state
    ...rows(
      "SELECT 'role permission ' || capability || ' has roles ' || array_to_string(roles, ',') || ' (default ' || array_to_string(default_roles, ',') || ')' FROM ops.role_permission WHERE roles <> default_roles ORDER BY capability",
    ),
    ...rows(
      "SELECT 'price set ' || id::text || ' (' || catalog || ') is scheduled by ' || source FROM commerce.price_set WHERE status = 'SCHEDULED' AND source <> 'SEED' ORDER BY catalog, effective_from, id",
    ),
    ...rows(
      "SELECT 'campaign ' || id::text || ' is ' || status || ' by ' || source FROM commerce.price_campaign WHERE (source = 'BACKOFFICE' AND status IN ('PROPOSED', 'SCHEDULED')) OR (source = 'SEED' AND (status <> 'SCHEDULED' OR ends_at IS NOT NULL)) ORDER BY id",
    ),
  ];
}

/**
 * The clean-start assertion of a run: the database a run starts on has NO departure at all (it was just reset to the migrations), so one found here is not a file's doing but a reset that did
 * not restore the seed, and every later "departure from clean" would be measured against a wrong clean. Throws with every departure named.
 */
export function assertCleanStart(departures: readonly Departure[]): void {
  if (departures.length > 0)
    throw new Error(
      `the integration database does not start the run clean (breakers, feature flags, role permissions, scheduled price sets):\n  ${departures.join('\n  ')}`,
    );
}

/** The departures `after` has that `before` did not: what the file in between left behind. */
export const newDepartures = (before: readonly Departure[], after: readonly Departure[]): Departure[] => {
  const was = new Set(before);
  return after.filter((entry) => !was.has(entry));
};

/** The breakers a file may trip: their rows now, and the statement that puts them back exactly as they were. */
export function breakerSnapshot(): () => void {
  const saved = rows(
    `SELECT format('UPDATE econ.breaker_state SET state = %L, tripped_at = %L, metrics_json = %L, cleared_by_admin_id = %L, cleared_at = %L WHERE breaker_id = %L',
              state, tripped_at, metrics_json::text, cleared_by_admin_id, cleared_at, breaker_id)
       FROM econ.breaker_state`,
  );
  return () => {
    for (const statement of saved) adminSql(statement);
  };
}

/** A file that needs a breaker GREEN sets it itself; it never relies on the file before it. */
export function setBreakerGreen(breakerId: string): void {
  adminSql(
    `UPDATE econ.breaker_state SET state = 'GREEN', tripped_at = NULL, cleared_by_admin_id = NULL, cleared_at = NULL WHERE breaker_id = '${breakerId}'`,
  );
}

/** The feature flags a file may flip (a breaker trips its kill switch): their rows now, and the statements that put them back exactly as they were (as the migrator: the flag trigger exempts nobody else without a step-up). */
export function flagSnapshot(): () => void {
  const saved = rows(
    `SELECT format('UPDATE ops.system_feature_flag SET enabled = %L, source = %L, updated_by_admin_id = %L, reason = %L WHERE flag_key = %L',
              enabled, source, updated_by_admin_id, reason, flag_key)
       FROM ops.system_feature_flag`,
  );
  return () => {
    if (saved.length > 0) asMigrator(saved.join(';\n'));
  };
}
