/**
 * The campaign checks of `db.mjs verify` (ENG-T8 P10, ADR-S-T8-10, migration 0037), in their own module so an integration test runs the same code against a real database. `query(sql)` answers one
 * statement as psql's unaligned, tuple-only text (columns joined by `|`).
 */

/** No campaign may hold more paid or open orders than its cap. The seat rule is `commerce.campaign_seats_taken()`, the one the application counts with. */
export const OVERSOLD_SQL = `SELECT count(*) FROM commerce.price_campaign c WHERE c.seat_cap IS NOT NULL AND commerce.campaign_seats_taken(c.id) > c.seat_cap`;

export function assertNoCampaignOversold(query) {
  const n = query(OVERSOLD_SQL).trim();
  if (n !== '0')
    throw new Error(`CAMPAIGN_OVERSOLD: ${n} campaign(s) hold more paid or open orders than their seat cap`);
}

const DEFINERS = [
  'commerce.campaign_propose(uuid,uuid,text,text,text,integer,timestamptz,timestamptz,integer,text)',
  'commerce.campaign_withdraw(uuid,uuid)',
  'commerce.campaign_reject(uuid,character,uuid)',
  'commerce.campaign_approve(uuid,character,uuid)',
  'commerce.campaign_cancel(uuid,character,uuid)',
  'commerce.campaign_end(uuid,character,uuid)',
];
/** Internal helpers: the definers call them as their owner; nobody else may. */
const HELPERS = [
  'commerce.campaign_admin_role(uuid,text)',
  'commerce.campaign_decision_locks()',
  'commerce.campaign_assert_step_up(uuid,character,text,character)',
  'commerce.campaign_lock_row(uuid,boolean)',
];
const DECISIONS = ['CAMPAIGN_REJECT', 'CAMPAIGN_APPROVE', 'CAMPAIGN_CANCEL', 'CAMPAIGN_END'];

/** 0037: pinned, migrator-owned, never PUBLIC; the definers for ops_api only; the decisions ceilinged at SUPER_ADMIN; and no campaign oversold. */
export function assertT8Campaigns(query) {
  const fail = (msg) => {
    throw new Error(`0037 assertion failed: ${msg}`);
  };
  const may = (role, fn) => query(`SELECT has_function_privilege('${role}', '${fn}', 'EXECUTE')`).trim();
  for (const [list, definer, forOps] of [
    [DEFINERS, 't', 't'],
    [HELPERS, 'f', 'f'],
  ])
    for (const fn of list) {
      const row = query(
        `SELECT p.prosecdef::text || '/' || pg_get_userbyid(p.proowner) || '/' || coalesce(array_to_string(p.proconfig, ','), '') FROM pg_proc p WHERE p.oid = to_regprocedure('${fn}')`,
      ).trim();
      if (!row.startsWith(`${definer === 't' ? 'true' : 'false'}/migrator/search_path=pg_catalog`))
        fail(`${fn} is not owned by the migrator with a pinned search_path (${row})`);
      if (may('public', fn) !== 'f') fail(`PUBLIC may execute ${fn}`);
      if (may('app_core', fn) !== 'f') fail(`app_core may execute ${fn}`);
      if (may('ops_api', fn) !== forOps) fail(`ops_api execute on ${fn} is not '${forOps}'`);
    }
  const ceilings = query(
    `SELECT string_agg(capability || ':' || array_to_string(ceiling, ','), ';' ORDER BY capability) FROM ops.role_permission WHERE capability IN (${DECISIONS.map((c) => `'${c}'`).join(', ')})`,
  ).trim();
  const expected = [...DECISIONS]
    .sort()
    .map((c) => `${c}:SUPER_ADMIN`)
    .join(';');
  if (ceilings !== expected) fail(`the campaign decisions are not ceilinged at SUPER_ADMIN (${ceilings})`);
  assertNoCampaignOversold(query);
}
