/**
 * The checks of `db.mjs verify` for migration 0047 (T8 P17.3): only the administrator opens or confirms a restore window, the core reads it, the functions that act on one are the core's alone, and every process that
 * serves the database may ask in which state it is.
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

/** What a process asks before it serves, and the table whose readers are the ones that ask. */
const STATE = 'ops.restore_state()';
const MARKER = 'ops.deployment_marker';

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
  [
    `${STATE} is a definer of the migrator with a pinned search_path, granted to app_core, ops_api and wiki_writer and to nobody else`,
    `SELECT p.prosecdef || '/' || pg_get_userbyid(p.proowner) || '/' || array_to_string(p.proconfig, ',') || '/' || has_function_privilege('public', p.oid, 'EXECUTE') || '/' ||
            (SELECT string_agg(CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee)::text END, ',' ORDER BY pg_get_userbyid(x.grantee))
               FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x WHERE x.grantee <> p.proowner)
       FROM pg_proc p WHERE p.oid = to_regprocedure('${STATE}')`,
    'true/migrator/search_path=pg_catalog, pg_temp/false/app_core,ops_api,wiki_writer',
  ],
  [
    `whoever reads ${MARKER} may ask ${STATE}, and nobody else`,
    `SELECT coalesce(string_agg(r.rolname, ',' ORDER BY r.rolname), '') FROM pg_roles r WHERE ${RUNTIME}
        AND has_any_column_privilege(r.oid, '${MARKER}', 'SELECT') <> has_function_privilege(r.oid, '${STATE}', 'EXECUTE')`,
    '',
  ],
];

export function assertT8RestoreWindow(query) {
  for (const [what, sql, expected] of FACTS) {
    const answer = query(sql).trim();
    if (answer !== expected) throw new Error(`0047 assertion failed: ${what} (got '${answer}')`);
  }
}
