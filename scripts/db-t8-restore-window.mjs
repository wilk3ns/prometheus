/**
 * The checks of `db.mjs verify` for migration 0047 (T8 P17.3): only the administrator opens or confirms a restore window, the core reads it, and the functions that act on one are the core's alone.
 * `query(sql)` answers one statement as psql's unaligned, tuple-only text.
 */
const TABLE = 'compliance.restore_window';
const TABLE_WRITES = 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER';
const COLUMN_WRITES = 'INSERT,UPDATE,REFERENCES';
const RUNTIME = "r.rolname !~ '^pg_' AND NOT r.rolsuper AND r.rolname <> 'migrator'";

const DEFINERS = [
  'compliance.restore_seed_account(uuid, timestamptz)',
  'compliance.restore_redate_art9(uuid, timestamptz)',
  'compliance.restore_window_replayed()',
  'compliance.read_erasure_ledger()',
];

/** @type {ReadonlyArray<readonly [string, string, string]>} [what must be true, the statement, its answer] */
const FACTS = [
  [
    `no role writes ${TABLE}`,
    `SELECT coalesce(string_agg(r.rolname, ',' ORDER BY r.rolname), '') FROM pg_roles r WHERE ${RUNTIME}
        AND (has_table_privilege(r.oid, '${TABLE}', '${TABLE_WRITES}') OR has_any_column_privilege(r.oid, '${TABLE}', '${COLUMN_WRITES}'))`,
    '',
  ],
  [
    `only app_core reads ${TABLE}`,
    `SELECT coalesce(string_agg(r.rolname, ',' ORDER BY r.rolname), '') FROM pg_roles r WHERE ${RUNTIME} AND has_any_column_privilege(r.oid, '${TABLE}', 'SELECT')`,
    'app_core',
  ],
  ...DEFINERS.map((fn) => [
    `${fn} is a definer of the migrator with a pinned search_path, executable by app_core alone`,
    `SELECT p.prosecdef || '/' || pg_get_userbyid(p.proowner) || '/' || array_to_string(p.proconfig, ',') || '/' || has_function_privilege('public', p.oid, 'EXECUTE') || '/' ||
            (SELECT coalesce(string_agg(r.rolname, ',' ORDER BY r.rolname), '') FROM pg_roles r WHERE ${RUNTIME} AND has_function_privilege(r.oid, p.oid, 'EXECUTE'))
       FROM pg_proc p WHERE p.oid = to_regprocedure('${fn}')`,
    'true/migrator/search_path=pg_catalog, pg_temp/false/app_core',
  ]),
  [
    'compliance.assert_restore_window_open is for those definers only',
    `SELECT count(*) FROM pg_roles r WHERE ${RUNTIME} AND has_function_privilege(r.oid, 'compliance.assert_restore_window_open()', 'EXECUTE')`,
    '0',
  ],
];

export function assertT8RestoreWindow(query) {
  for (const [what, sql, expected] of FACTS) {
    const answer = query(sql).trim();
    if (answer !== expected) throw new Error(`0047 assertion failed: ${what} (got '${answer}')`);
  }
}
