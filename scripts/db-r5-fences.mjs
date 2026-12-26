/**
 * The checks of `db.mjs verify` for migrations 0042 to 0045 (T8 gate R5 and what followed it): the fences of the ops-api login, who purges what a step-up left behind, and the one way to a human takeover. `query(sql)`
 * answers one statement as psql's unaligned, tuple-only text.
 */
const PURGE_FN = 'ops.purge_step_up_submissions()';
const TAKEOVER_FN = 'msg.api_set_takeover(uuid, character, uuid, uuid, boolean, text, text)';
const DEFINERS = [
  'commerce.guard_so_ops_insert()',
  'apps.guard_checklist_item_ops()',
  'msg.guard_message_ops_insert()',
  'apps.guard_application_ops()',
  'apps.guard_correction_request_ops()',
  'apps.guard_curator_request_ops()',
  'compliance.guard_attestation_ops_insert()',
  'ops.guard_audit_ops_insert()',
  'ops.guard_ticket_ops_update()',
  'ops.guard_webauthn_challenge_delete()',
  PURGE_FN,
  TAKEOVER_FN,
];

/** [what must be true, the SQL that says so] */
const FACTS = [
  [
    'the fences, the purge and the takeover are migrator-owned definers with a pinned search_path that PUBLIC may not execute',
    `SELECT count(*) = ${DEFINERS.length} FROM pg_proc p WHERE p.oid IN (${DEFINERS.map((fn) => `to_regprocedure('${fn}')`).join(', ')})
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
  [
    'the ops-api may execute the takeover, and no role outside it may',
    `SELECT has_function_privilege('ops_api_server', '${TAKEOVER_FN}', 'EXECUTE') AND NOT EXISTS (SELECT 1 FROM pg_roles r WHERE r.rolname !~ '^pg_' AND NOT r.rolsuper AND r.rolname <> 'migrator'
        AND NOT pg_has_role(r.oid, 'ops_api', 'MEMBER') AND has_function_privilege(r.oid, '${TAKEOVER_FN}', 'EXECUTE'))`,
  ],
  [
    'the ops-api login creates no thread and writes no column of one but last_message_at',
    `SELECT NOT has_table_privilege('ops_api_server', 'msg.conversation_thread', 'INSERT,UPDATE,DELETE') AND NOT has_any_column_privilege('ops_api_server', 'msg.conversation_thread', 'INSERT')
        AND (SELECT string_agg(a.attname, ',') FROM pg_attribute a WHERE a.attrelid = 'msg.conversation_thread'::regclass AND a.attnum > 0 AND NOT a.attisdropped
              AND has_column_privilege('ops_api_server', a.attrelid, a.attnum, 'UPDATE')) = 'last_message_at'`,
  ],
  [
    'the ops-api login does not write who raised a ticket, when it was moved unpaged or when it was paged',
    `SELECT NOT has_table_privilege('ops_api_server', 'ops.discrepancy_ticket', 'INSERT,UPDATE,DELETE')
        AND NOT has_column_privilege('ops_api_server', 'ops.discrepancy_ticket', 'raised_by_ops', 'UPDATE') AND NOT has_column_privilege('ops_api_server', 'ops.discrepancy_ticket', 'ops_moved_unpaged_at', 'UPDATE')
        AND NOT has_column_privilege('ops_api_server', 'ops.discrepancy_ticket', 'tg_alert_sent_at', 'UPDATE')`,
  ],
  [
    'the core reads what its rejection watch asks for',
    `SELECT has_table_privilege('app_core', 'wiki.curator_request_outcome', 'SELECT') AND has_table_privilege('app_core', 'apps.wiki_curator_request', 'SELECT') AND has_table_privilege('app_core', 'ops.discrepancy_ticket', 'SELECT')`,
  ],
];

export function assertT8R5Fences(query) {
  for (const [what, sql] of FACTS)
    if (query(sql).trim() !== 't') throw new Error(`0042-0045 assertion failed: ${what}`);
}
