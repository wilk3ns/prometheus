/**
 * The checks of `db.mjs verify` for migration 0042 (T8 gate R5): the two fences of the ops-api login and who purges what a step-up left behind. `query(sql)` answers one statement as psql's
 * unaligned, tuple-only text.
 */
const PURGE_FN = 'ops.purge_step_up_submissions()';

/** [what must be true, the SQL that says so] */
const FACTS = [
  [
    'the fences and the purge are migrator-owned definers with a pinned search_path that PUBLIC may not execute',
    `SELECT count(*) = 3 FROM pg_proc p WHERE p.oid IN (to_regprocedure('commerce.guard_so_ops_insert()'), to_regprocedure('apps.guard_checklist_item_ops()'), to_regprocedure('${PURGE_FN}'))
        AND p.prosecdef AND pg_get_userbyid(p.proowner) = 'migrator' AND array_to_string(p.proconfig, ',') = 'search_path=pg_catalog, pg_temp'
        AND NOT has_function_privilege('public', p.oid, 'EXECUTE')`,
  ],
  [
    'only app_core may execute the purge',
    `SELECT string_agg(r.rolname, ',') = 'app_core' FROM pg_roles r WHERE r.rolname !~ '^pg_' AND NOT r.rolsuper AND r.rolname <> 'migrator' AND has_function_privilege(r.oid, '${PURGE_FN}', 'EXECUTE')`,
  ],
  [
    'nobody but the owner deletes a submission or a verification',
    `SELECT count(*) = 0 FROM pg_roles r WHERE r.rolname !~ '^pg_' AND NOT r.rolsuper AND r.rolname <> 'migrator'
        AND (has_table_privilege(r.oid, 'ops.step_up_submission', 'DELETE,TRUNCATE') OR has_table_privilege(r.oid, 'ops.step_up_verification', 'DELETE,TRUNCATE'))`,
  ],
  [
    'no foreign key ties a submission to its challenge',
    `SELECT count(*) = 0 FROM pg_constraint WHERE conrelid = 'ops.step_up_submission'::regclass AND contype = 'f'`,
  ],
];

export function assertT8R5Fences(query) {
  for (const [what, sql] of FACTS)
    if (query(sql).trim() !== 't') throw new Error(`0042 assertion failed: ${what}`);
}
