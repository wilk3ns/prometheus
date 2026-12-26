/**
 * The definer checks of `db.mjs verify` for migrations 0039 and 0040 (T8 P13). Each function has exactly ONE runtime role that may call it: the experiment health and halt and the student's
 * acknowledgement belong to the public core, the effects of an ops correction and the retry to the ops-api. `query(sql)` answers one statement as psql's unaligned, tuple-only text.
 */
const CALLER_OF = {
  'tel.experiment_health(text)': 'app_core',
  'tel.experiment_auto_halt(text,text,jsonb)': 'app_core',
  'identity.ack_minor_notice(uuid,character)': 'app_core',
  'commerce.api_revoke_links_of_orders(uuid,character,uuid[])': 'ops_api',
  'apps.api_mark_snapshots_minor(uuid,character,uuid)': 'ops_api',
  'apps.api_minor_slot_group(uuid,character,uuid,uuid,text,jsonb)': 'ops_api',
  'commerce.api_retry_obligation_now(uuid,character,uuid,text)': 'ops_api',
};
const RUNTIME_ROLES = ['public', 'app_core', 'ops_api', 'ops_admin', 'wiki_writer', 'telemetry_writer'];

export function assertT8P13Definers(query) {
  for (const [fn, caller] of Object.entries(CALLER_OF)) {
    const shape = query(
      `SELECT p.prosecdef::text || '/' || pg_get_userbyid(p.proowner) || '/' || coalesce(array_to_string(p.proconfig, ','), '') FROM pg_proc p WHERE p.oid = to_regprocedure('${fn}')`,
    ).trim();
    if (shape !== 'true/migrator/search_path=pg_catalog, pg_temp')
      throw new Error(
        `P13 assertion failed: ${fn} is not a migrator-owned definer with a pinned search_path (${shape})`,
      );
    for (const role of RUNTIME_ROLES) {
      const may = query(`SELECT has_function_privilege('${role}', '${fn}', 'EXECUTE')`).trim() === 't';
      if (may !== (role === caller))
        throw new Error(`P13 assertion failed: ${role} ${may ? 'may' : 'may not'} execute ${fn}`);
    }
  }
}
