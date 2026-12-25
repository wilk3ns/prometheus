/**
 * The checks of `db.mjs verify` for migrations 0041 and 0046 (T8 P13b, P17.1): who may say that a step-up was verified, who may read what was submitted, and what the L0 watchdog's role holds.
 * `query(sql)` answers one statement as psql's unaligned, tuple-only text.
 */
const WATCHDOG = 'ops_l0_watchdog';
/** The functions that end a session of the ops-api login: the only definers the migrator does not own. */
export const TERMINATE_FNS = ['ops.terminate_ops_l0_holder(integer)', 'ops.terminate_ops_session(integer)'];

/** [what must be true, the SQL that says so] */
const FACTS = [
  [
    'the ops-api submits an assertion and names neither its digest, its action nor its lifetime',
    `SELECT has_column_privilege('ops_api', 'ops.step_up_submission', 'signature', 'INSERT')
        AND NOT has_column_privilege('ops_api', 'ops.step_up_submission', 'assertion_sha256', 'INSERT')
        AND NOT has_column_privilege('ops_api', 'ops.step_up_submission', 'action_type', 'INSERT')
        AND NOT has_column_privilege('ops_api', 'ops.step_up_submission', 'expires_at', 'INSERT')
        AND NOT has_any_column_privilege('ops_api', 'ops.step_up_submission', 'SELECT,UPDATE')`,
  ],
  [
    'the core alone records a verification, and nobody but the owner changes or deletes one',
    `SELECT string_agg(r.rolname, ',') = 'app_core' FROM pg_roles r WHERE r.rolname !~ '^pg_' AND NOT r.rolsuper AND r.rolname <> 'migrator'
        AND (has_any_column_privilege(r.oid, 'ops.step_up_verification', 'INSERT,UPDATE') OR has_table_privilege(r.oid, 'ops.step_up_verification', 'DELETE,TRUNCATE'))`,
  ],
  [
    'the core never updates or deletes a verification',
    `SELECT NOT has_any_column_privilege('app_core', 'ops.step_up_verification', 'UPDATE') AND NOT has_table_privilege('app_core', 'ops.step_up_verification', 'DELETE,TRUNCATE')`,
  ],
  [
    'the ops-api login cannot record a verification',
    `SELECT NOT has_any_column_privilege('ops_api_server', 'ops.step_up_verification', 'INSERT,UPDATE')`,
  ],
  [
    'assert_step_up_bound is for the definers of the migrator only',
    `SELECT count(*) = 0 FROM pg_roles r WHERE r.rolname !~ '^pg_' AND NOT r.rolsuper AND r.rolname <> 'migrator'
        AND has_function_privilege(r.oid, 'ops.assert_step_up_bound(uuid,character,text,text)', 'EXECUTE')`,
  ],
  [
    'app_core holds nothing on compliance.applicant_vat_evidence_link',
    `SELECT NOT has_table_privilege('app_core', 'compliance.applicant_vat_evidence_link', 'SELECT,INSERT,UPDATE,DELETE')`,
  ],
  [
    'the eleven fences of the ops-api login are there and enabled',
    `SELECT string_agg(tgrelid::regclass::text || '.' || tgname, ',' ORDER BY tgname) =
            'ops.admin_audit_log.trg_admin_audit_ops_guard,apps.application.trg_application_ops_guard,compliance.checkout_attestation_log.trg_attestation_ops_guard,apps.checklist_item.trg_checklist_item_ops_guard,apps.document_correction_request.trg_dcr_ops_guard,apps.due_timer.trg_due_timer_ops_guard,apps.due_timer.trg_due_timer_ops_update_guard,msg.conversation_message.trg_message_ops_guard,msg.outbox.trg_outbox_ops_guard,ops.discrepancy_ticket.trg_ticket_ops_guard,apps.wiki_curator_request.trg_wcr_ops_guard'
       FROM pg_trigger WHERE tgname ~ '_ops_(update_)?guard$' AND tgenabled = 'O'`,
  ],
  [
    `${WATCHDOG} is a powerless NOLOGIN role`,
    `SELECT count(*) = 1 FROM pg_roles WHERE rolname = '${WATCHDOG}' AND NOT (rolcanlogin OR rolsuper OR rolcreatedb OR rolcreaterole OR rolbypassrls OR rolreplication)`,
  ],
  [
    `${WATCHDOG} is a member of pg_signal_backend and of nothing else`,
    `SELECT coalesce(string_agg(g.rolname, ','), '') = 'pg_signal_backend' FROM pg_auth_members am JOIN pg_roles g ON g.oid = am.roleid JOIN pg_roles m ON m.oid = am.member WHERE m.rolname = '${WATCHDOG}'`,
  ],
  [
    `nobody but a superuser is a member of ${WATCHDOG}`,
    `SELECT count(*) = 0 FROM pg_auth_members am JOIN pg_roles g ON g.oid = am.roleid JOIN pg_roles m ON m.oid = am.member WHERE g.rolname = '${WATCHDOG}' AND NOT m.rolsuper`,
  ],
  [
    `${WATCHDOG} cannot create in the schema ops`,
    `SELECT NOT has_schema_privilege('${WATCHDOG}', 'ops', 'CREATE')`,
  ],
  [
    `the functions that end a session are the ONLY objects ${WATCHDOG} owns, definers with a pinned search_path`,
    `SELECT string_agg(p.oid::regprocedure::text || '/' || p.prosecdef::text || '/' || array_to_string(p.proconfig, ','), ',' ORDER BY p.oid::regprocedure::text) = '${TERMINATE_FNS.map((fn) => `${fn}/true/search_path=pg_catalog, pg_temp`).join(',')}'
       FROM pg_proc p WHERE pg_get_userbyid(p.proowner) = '${WATCHDOG}'`,
  ],
  ...TERMINATE_FNS.flatMap((fn) => [
    [
      `only app_core may execute ${fn}`,
      `SELECT string_agg(r.rolname, ',') = 'app_core' FROM pg_roles r WHERE r.rolname !~ '^pg_' AND NOT r.rolsuper AND r.rolname <> '${WATCHDOG}'
        AND has_function_privilege(r.oid, '${fn}', 'EXECUTE')`,
    ],
    [
      `the ops-api login cannot execute ${fn}`,
      `SELECT NOT has_function_privilege('ops_api_server', '${fn}', 'EXECUTE')`,
    ],
  ]),
];

export function assertT8P13bStepUp(query) {
  for (const [what, sql] of FACTS)
    if (query(sql).trim() !== 't') throw new Error(`0041 / 0046 assertion failed: ${what}`);
}
