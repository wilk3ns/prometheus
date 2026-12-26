// Rollback preflights (ENG-T6 TECH_CONSULT-18 5 / 18a R-C): a registry of read-only checks that must pass before `dbmate rollback`
// reverses a given migration. A migration is never edited after it has shipped, so the guard against a destructive `down` lives
// here, keyed by the migration VERSION, and `scripts/db.mjs` runs it for `rollback`, `verify` and `rollback-check`.
//
// A later migration registers its own check here (it never adds a guard to its `down`). A check returns `undefined` when the
// rollback is safe, or a refusal `{ code, detail }` whose detail carries counts only (never a composite key: those encode
// citizenship and diploma).

/**
 * 0016 (`2026120700016`, T5 M-C): its `down` restores `UNIQUE (composite_key, wiki_versions_hash)`. A blueprint compiled at two
 * compiler versions (the same key and hash) then violates it (SQLSTATE 23505), so the rollback is refused while an older row of
 * such a pair is still referenced by an application (the newer artifact would have to replace it silently).
 */
export const CHECK_0016_SQL = `SELECT count(*) FROM (
  SELECT c.composite_key, c.wiki_versions_hash, count(*) AS blocking
    FROM apps.compiled_blueprint c
   WHERE EXISTS (SELECT 1 FROM apps.application a WHERE a.compiled_blueprint_id = c.id)
     AND EXISTS (SELECT 1 FROM apps.compiled_blueprint n
                  WHERE n.composite_key = c.composite_key AND n.wiki_versions_hash = c.wiki_versions_hash
                    AND (c.compiler_version, c.id) < (n.compiler_version, n.id))
   GROUP BY 1, 2) blocked`;

function check0016(psql, database) {
  const groups = Number(psql(database, CHECK_0016_SQL));
  if (groups === 0) return undefined;
  return {
    code: 'ROLLBACK_PREFLIGHT_0016_DUPLICATE_BLUEPRINT_KEY',
    detail: `${groups} (composite_key, wiki_versions_hash) group(s) have an older compiler version still referenced by an application`,
  };
}

/**
 * 0017 (`2026120800017`, T6 M-A1, TC-20 1.P): its `down` drops msg/ops/tel/fb and the T6 columns. It is refused while irreversible
 * or append-only state exists: exports pending erasure, promo restorations, CB04 revisions, T6 ledger rows, live T6 timers, and any row of
 * the append-only audit tables (ops.admin_audit_log, wiki.human_edit_receipt, econ.breaker_event). Counts only.
 */
export const CHECK_0017_QUERIES = [
  [
    'EXPORTS_PENDING_ERASURE',
    "SELECT (SELECT count(*) FROM vault.handover_export) + (SELECT count(*) FROM vault.blob_erasure_queue WHERE bucket = 'exports')",
  ],
  ['PROMO_RESTORATIONS', 'SELECT count(*) FROM commerce.credit_ledger WHERE origin_root_id IS NOT NULL'],
  [
    'CB04_REVISIONS',
    "SELECT count(*) FROM wiki.node_revision WHERE quarantine_reason_code = 'CB04_REFUND_SIGNAL'",
  ],
  [
    'T6_LEDGER_ROWS',
    "SELECT count(*) FROM econ.ai_usage_ledger WHERE subsystem = 'FEEDBACK_CLUSTERING' OR outcome = 'HEDGE_CANCELLED'",
  ],
  [
    'LIVE_T6_TIMERS',
    "SELECT count(*) FROM apps.due_timer WHERE kind IN ('VOICE_SESSION_TIMEOUT','SCENARIO_A_AUTO_RESOLVE_14D','VAULT_PURGE_WARNING_7D','VAULT_PURGE_DUE','BLUEPRINT_COLD_ESCALATE','HANDOVER_EXPORT_EXPIRE') AND fired_at IS NULL AND cancelled_at IS NULL",
  ],
  ['ADMIN_AUDIT_LOG_ROWS', 'SELECT count(*) FROM ops.admin_audit_log'],
  ['HUMAN_EDIT_RECEIPT_ROWS', 'SELECT count(*) FROM wiki.human_edit_receipt'],
  ['BREAKER_EVENT_ROWS', 'SELECT count(*) FROM econ.breaker_event'],
];

function check0017(psql, database) {
  const hits = CHECK_0017_QUERIES.map(([name, sql]) => [name, Number(psql(database, sql))]).filter(
    ([, n]) => n > 0,
  );
  if (hits.length === 0) return undefined;
  return {
    code: 'ROLLBACK_PREFLIGHT_0017_T6_STATE_EXISTS',
    detail: hits.map(([name, n]) => `${name}=${n}`).join(', '),
  };
}

/**
 * 0018 (`2026120800018`, T6 M-A3, TC-20 1.P): its `down` drops the refund-approval request table (an append-only approval record), the
 * correction requests and the AWAITING_APPROVAL status. It is refused while any of that state exists. Counts only.
 */
export const CHECK_0018_QUERIES = [
  ['REFUND_APPROVAL_REQUESTS', 'SELECT count(*) FROM commerce.refund_approval_request'],
  ['DOCUMENT_CORRECTION_REQUESTS', 'SELECT count(*) FROM apps.document_correction_request'],
  [
    'AWAITING_APPROVAL_OBLIGATIONS',
    "SELECT count(*) FROM commerce.settlement_obligation WHERE status = 'AWAITING_APPROVAL'",
  ],
];

function check0018(psql, database) {
  const hits = CHECK_0018_QUERIES.map(([name, sql]) => [name, Number(psql(database, sql))]).filter(
    ([, n]) => n > 0,
  );
  if (hits.length === 0) return undefined;
  return {
    code: 'ROLLBACK_PREFLIGHT_0018_REFUND_APPROVAL_STATE_EXISTS',
    detail: hits.map(([name, n]) => `${name}=${n}`).join(', '),
  };
}

/**
 * 0021 (`2026121000021`, T6 M-C2a cycle 2): its `down` drops the founder's permission history and the retained WebAuthn assertions (evidence for the
 * independent re-verification) and restores the 3-role approver CHECK. It is refused while any of that state exists (the `down` itself raises the same
 * three conditions, so a `dbmate rollback` run outside `scripts/db.mjs` cannot lose them either). Counts only.
 */
export const CHECK_0021_QUERIES = [
  ['ROLE_PERMISSION_CHANGES', 'SELECT count(*) FROM ops.role_permission_change'],
  ['WEBAUTHN_ASSERTIONS', 'SELECT count(*) FROM ops.admin_webauthn_assertion'],
  [
    'APPROVER_ROLES_OUTSIDE_THE_0018_SET',
    "SELECT count(*) FROM commerce.refund_approval_request WHERE approver_role IN ('STUDENT_SUPPORT', 'WIKI_EDITOR')",
  ],
];

function check0021(psql, database) {
  const hits = CHECK_0021_QUERIES.map(([name, sql]) => [name, Number(psql(database, sql))]).filter(
    ([, n]) => n > 0,
  );
  if (hits.length === 0) return undefined;
  return {
    code: 'ROLLBACK_PREFLIGHT_0021_RBAC_OR_STEP_UP_EVIDENCE_EXISTS',
    detail: hits.map(([name, n]) => `${name}=${n}`).join(', '),
  };
}

/**
 * 0022 (`2026121000022`, T6 M-C2b): its `down` drops `wiki.crawl_run`, narrows the curator-request and receipt CHECKs and drops `allowlist.active` (which
 * would silently re-allow a host an admin denied). It is refused while any of that state exists (the `down` raises the same conditions). Counts only.
 */
export const CHECK_0022_QUERIES = [
  ['CRAWL_RUNS', 'SELECT count(*) FROM wiki.crawl_run'],
  [
    'OPTION_B_REQUESTS',
    "SELECT count(*) FROM apps.wiki_curator_request WHERE kind IN ('ALLOWLIST_UPSERT', 'CRAWL_TARGET_UPSERT', 'CRAWL_RUN_TRIGGER', 'SEASONAL_BUILD_TRIGGER')",
  ],
  [
    'OPTION_B_RECEIPTS',
    "SELECT count(*) FROM wiki.human_edit_receipt WHERE action IN ('ALLOWLIST_UPSERT', 'CRAWL_TARGET_UPSERT', 'CRAWL_RUN_TRIGGER', 'SEASONAL_BUILD_TRIGGER')",
  ],
  ['DEACTIVATED_ALLOWLIST_HOSTS', 'SELECT count(*) FROM wiki.official_domain_allowlist WHERE NOT active'],
  [
    'BOUND_CRAWL_TARGETS',
    'SELECT count(*) FROM wiki.crawl_target WHERE bound_layer IS NOT NULL OR season IS NOT NULL',
  ],
];

function check0022(psql, database) {
  const hits = CHECK_0022_QUERIES.map(([name, sql]) => [name, Number(psql(database, sql))]).filter(
    ([, n]) => n > 0,
  );
  if (hits.length === 0) return undefined;
  return {
    code: 'ROLLBACK_PREFLIGHT_0022_CRAWLER_ADMIN_STATE_EXISTS',
    detail: hits.map(([name, n]) => `${name}=${n}`).join(', '),
  };
}

/**
 * 0023 (`2026121200023`, T6 M-C3 part 2): its `down` drops `ops.webauthn_assertion_verdict`, the append-only record of what the independent auditor concluded about each stored
 * admin assertion. It is refused while a verdict exists (the `down` raises the same condition): the audit evidence is never dropped silently. Counts only.
 */
export const CHECK_0023_QUERIES = [
  ['ASSERTION_VERDICTS', 'SELECT count(*) FROM ops.webauthn_assertion_verdict'],
];

function check0023(psql, database) {
  const hits = CHECK_0023_QUERIES.map(([name, sql]) => [name, Number(psql(database, sql))]).filter(
    ([, n]) => n > 0,
  );
  if (hits.length === 0) return undefined;
  return {
    code: 'ROLLBACK_PREFLIGHT_0023_ASSERTION_VERDICTS_EXIST',
    detail: hits.map(([name, n]) => `${name}=${n}`).join(', '),
  };
}

/**
 * 0024 (`2026121200024`, T6 M-C3 part 4): its `down` drops the document-override definer, the human-message guard, the promo mint definer and guards and the swap-unlock marker. It is refused while a document the override decided
 * (`report_json ? 'ops_override'`), a staff message (`OUTBOUND_HUMAN`) or an unlocked dispute swap exists (the `down` raises the same condition): guarded history is never unguarded silently. Counts only.
 */
export const CHECK_0024_QUERIES = [
  ['OVERRIDDEN_DOCUMENTS', "SELECT count(*) FROM vault.document WHERE report_json ? 'ops_override'"],
  ['STAFF_MESSAGES', "SELECT count(*) FROM msg.conversation_message WHERE direction = 'OUTBOUND_HUMAN'"],
  [
    'UNLOCKED_DISPUTE_SWAPS',
    'SELECT count(*) FROM commerce.settlement_obligation WHERE swap_unlocked_at IS NOT NULL',
  ],
];

function check0024(psql, database) {
  const hits = CHECK_0024_QUERIES.map(([name, sql]) => [name, Number(psql(database, sql))]).filter(
    ([, n]) => n > 0,
  );
  if (hits.length === 0) return undefined;
  return {
    code: 'ROLLBACK_PREFLIGHT_0024_MANUAL_RESOLUTION_STATE_EXISTS',
    detail: hits.map(([name, n]) => `${name}=${n}`).join(', '),
  };
}

/**
 * 0025 (`2026121400025`, T7 M-0.1): its `down` drops `commerce.refund_approval_request.created_by_admin_id`, the creator evidence behind the approver <> creator rule of a staff refund. It is
 * refused while any request carries one (the `down` raises the same condition). Counts only.
 */
export const CHECK_0025_QUERIES = [
  [
    'CREATOR_RECORDED',
    'SELECT count(*) FROM commerce.refund_approval_request WHERE created_by_admin_id IS NOT NULL',
  ],
];

function check0025(psql, database) {
  const hits = CHECK_0025_QUERIES.map(([name, sql]) => [name, Number(psql(database, sql))]).filter(
    ([, n]) => n > 0,
  );
  if (hits.length === 0) return undefined;
  return {
    code: 'ROLLBACK_PREFLIGHT_0025_REFUND_CREATOR_EVIDENCE_EXISTS',
    detail: hits.map(([name, n]) => `${name}=${n}`).join(', '),
  };
}

/**
 * 0026 (`2026121400026`, T7 M-0.2): its `down` narrows the curator inbox back to the urgent quarantine, drops `apps.application.resolve_requested_at` and removes the two route capabilities.
 * It is refused while a CB-04 paid-flag re-audit request exists or the founder has ever changed one of the two capabilities (the `down` raises the same conditions). Counts only.
 */
export const CHECK_0026_QUERIES = [
  [
    'PAID_FLAG_REAUDIT_REQUESTS',
    "SELECT count(*) FROM apps.wiki_curator_request WHERE kind = 'PAID_FLAG_REAUDIT'",
  ],
  [
    'CAPABILITY_HISTORY',
    "SELECT count(*) FROM ops.role_permission_change WHERE capability IN ('EXPERIMENT_WORK', 'CHANNEL_SPEND_WORK')",
  ],
];

function check0026(psql, database) {
  const hits = CHECK_0026_QUERIES.map(([name, sql]) => [name, Number(psql(database, sql))]).filter(
    ([, n]) => n > 0,
  );
  if (hits.length === 0) return undefined;
  return {
    code: 'ROLLBACK_PREFLIGHT_0026_T7_M02_STATE_EXISTS',
    detail: hits.map(([name, n]) => `${name}=${n}`).join(', '),
  };
}

/**
 * 0028 (`2026121500028`, T7 M-P): its `down` drops `commerce.price_set` (every proposal, decision and approver of a price list), the `price_set_id` pin of every order and the four price capabilities. It is refused while a
 * back-office price set exists or the founder has ever changed one of the four capabilities (the `down` raises the same conditions). Counts only.
 */
export const CHECK_0028_QUERIES = [
  ['BACKOFFICE_PRICE_SETS', "SELECT count(*) FROM commerce.price_set WHERE source = 'BACKOFFICE'"],
  [
    'CAPABILITY_HISTORY',
    "SELECT count(*) FROM ops.role_permission_change WHERE capability IN ('PRICE_CATALOG_READ', 'PRICE_CATALOG_WORK', 'PRICE_SET_APPROVE', 'PRICE_SET_CANCEL')",
  ],
];

function check0028(psql, database) {
  const hits = CHECK_0028_QUERIES.map(([name, sql]) => [name, Number(psql(database, sql))]).filter(
    ([, n]) => n > 0,
  );
  if (hits.length === 0) return undefined;
  return {
    code: 'ROLLBACK_PREFLIGHT_0028_PRICE_SET_STATE_EXISTS',
    detail: hits.map(([name, n]) => `${name}=${n}`).join(', '),
  };
}

/**
 * 0029 (`2026121700029`, T7 M-Q): its `down` restores the narrower `close_reason` CHECK, which has no home for `ATTEMPTS_EXHAUSTED`. It is refused while an order was closed for exhausted payment attempts (the
 * `down` raises the same condition). The purchase holds are derived from the orders and rebuilt by the up, so dropping them is not a loss. Counts only.
 */
export const CHECK_0029_QUERIES = [
  [
    'ATTEMPTS_EXHAUSTED_ORDERS',
    'SELECT count(*) FROM commerce."order" WHERE close_reason = \'ATTEMPTS_EXHAUSTED\'',
  ],
];

function check0029(psql, database) {
  const hits = CHECK_0029_QUERIES.map(([name, sql]) => [name, Number(psql(database, sql))]).filter(
    ([, n]) => n > 0,
  );
  if (hits.length === 0) return undefined;
  return {
    code: 'ROLLBACK_PREFLIGHT_0029_ATTEMPTS_EXHAUSTED_ORDERS_EXIST',
    detail: hits.map(([name, n]) => `${name}=${n}`).join(', '),
  };
}

/**
 * 0030 (`2026121700030`, T7 M-Q): its `down` drops the `document_id` / `slot_group_id` columns of `identity.consent_record` and narrows its kind CHECK. It is refused while an Art. 9 health-upload consent exists
 * (that evidence would be destroyed with its columns; the `down` raises the same condition). Counts only.
 */
export const CHECK_0030_QUERIES = [
  [
    'ART9_CONSENT_ROWS',
    "SELECT count(*) FROM identity.consent_record WHERE consent_kind = 'ART9_HEALTH_UPLOAD'",
  ],
];

function check0030(psql, database) {
  const hits = CHECK_0030_QUERIES.map(([name, sql]) => [name, Number(psql(database, sql))]).filter(
    ([, n]) => n > 0,
  );
  if (hits.length === 0) return undefined;
  return {
    code: 'ROLLBACK_PREFLIGHT_0030_ART9_CONSENT_EVIDENCE_EXISTS',
    detail: hits.map(([name, n]) => `${name}=${n}`).join(', '),
  };
}

/**
 * 0032 (`2026121800032`, T7 M-R2 R2): its `down` drops `commerce.price_campaign` (every proposal, decision and approver of a campaign) and the `campaign_id` / `campaign_pct` terms of every order. It is refused while a
 * back-office campaign exists, an order was priced under a campaign other than the seed, or the seed itself was decided, ended or closed (re-applying the up would reopen the Founding Beta) (the `down` raises the same conditions). The seed's own orders lose nothing: `founding_beta_applied` still says it. Counts only.
 */
export const CHECK_0032_QUERIES = [
  ['BACKOFFICE_CAMPAIGNS', "SELECT count(*) FROM commerce.price_campaign WHERE source = 'BACKOFFICE'"],
  [
    'SEED_STATE_MOVED',
    "SELECT count(*) FROM commerce.price_campaign WHERE id = '5eed0000-0000-4000-8000-00000000be7a' AND (status <> 'SCHEDULED' OR ended_at IS NOT NULL OR decided_at IS NOT NULL OR closed_at IS NOT NULL)",
  ],
  [
    'ORDERS_UNDER_OTHER_CAMPAIGNS',
    'SELECT count(*) FROM commerce."order" WHERE campaign_id IS NOT NULL AND campaign_id <> \'5eed0000-0000-4000-8000-00000000be7a\'',
  ],
];

function check0032(psql, database) {
  const hits = CHECK_0032_QUERIES.map(([name, sql]) => [name, Number(psql(database, sql))]).filter(
    ([, n]) => n > 0,
  );
  if (hits.length === 0) return undefined;
  return {
    code: 'ROLLBACK_PREFLIGHT_0032_CAMPAIGN_STATE_EXISTS',
    detail: hits.map(([name, n]) => `${name}=${n}`).join(', '),
  };
}

/**
 * 0033 (`2026121800033`, T7 M-R2 R4): its `down` restores `founding_beta_applied` as "this order carries a campaign". The old shape cannot say WHICH campaign, so the down is refused while an order carries a campaign other than
 * the founding-beta seed (the `down` raises the same condition). Counts only.
 */
export const CHECK_0033_QUERIES = [
  [
    'ORDERS_UNDER_OTHER_CAMPAIGNS',
    'SELECT count(*) FROM commerce."order" WHERE campaign_id IS NOT NULL AND campaign_id <> \'5eed0000-0000-4000-8000-00000000be7a\'',
  ],
];

function check0033(psql, database) {
  const hits = CHECK_0033_QUERIES.map(([name, sql]) => [name, Number(psql(database, sql))]).filter(
    ([, n]) => n > 0,
  );
  if (hits.length === 0) return undefined;
  return {
    code: 'ROLLBACK_PREFLIGHT_0033_CAMPAIGN_ORDERS_EXIST',
    detail: hits.map(([name, n]) => `${name}=${n}`).join(', '),
  };
}

/**
 * A scratch database is one the verify and the tests create and drop: its NAME says so (`_it`, `_migcheck`) AND it holds no order (reviewer P2 N-1: a name alone must never be the
 * reason a real database's rehearsal marker or erasure evidence may be dropped; a database called `x_it` with orders is a real one).
 */
function isScratchDatabase(psql, database) {
  if (!(/_it$/.test(database) || database.includes('_migcheck'))) return false;
  return psql(database, 'SELECT count(*) FROM commerce."order"') === '0';
}

/**
 * 0034 (`2026121900034`, T8 P2): its `down` drops `ops.deployment_marker`, the one durable fact "a rehearsal ever ran in this database" that the production cutover refuses to forget. The rollback is
 * refused once the marker says a rehearsal ran, unless the database is a scratch one (`isScratchDatabase`: an `_it` or `_migcheck` name AND no order). Counts only.
 */
function check0034(psql, database) {
  if (isScratchDatabase(psql, database)) return undefined;
  if (psql(database, 'SELECT count(*) FROM ops.deployment_marker WHERE rehearsal_ever') === '0')
    return undefined;
  return {
    code: 'ROLLBACK_PREFLIGHT_0034_REHEARSAL_MARKER_SET',
    detail:
      'ops.deployment_marker.rehearsal_ever is true: its down would forget that a rehearsal ran in this database',
  };
}

/**
 * 0035 (`2026121900035`, T8 P8a): its `down` drops `compliance.erasure_ledger` (the memory a restore replays) and restores the 4-argument override. The rollback is refused outside a scratch database
 * (an `_it` or `_migcheck` one) while the ledger holds a row or an Article 9 consent has been withdrawn (the withdrawal rows are the evidence of an erasure the older functions know nothing about). Counts only.
 */
export const CHECK_0035_QUERIES = [
  ['ERASURE_LEDGER_ROWS', 'SELECT count(*) FROM compliance.erasure_ledger'],
  [
    'ART9_WITHDRAWALS',
    "SELECT count(*) FROM identity.consent_record WHERE consent_kind = 'ART9_HEALTH_UPLOAD' AND NOT granted",
  ],
];

function check0035(psql, database) {
  if (isScratchDatabase(psql, database)) return undefined;
  const hits = CHECK_0035_QUERIES.map(([name, sql]) => [name, Number(psql(database, sql))]).filter(
    ([, n]) => n > 0,
  );
  if (hits.length === 0) return undefined;
  return {
    code: 'ROLLBACK_PREFLIGHT_0035_ERASURE_EVIDENCE_EXISTS',
    detail: hits.map(([name, n]) => `${name}=${n}`).join(', '),
  };
}

/**
 * 0037 (`2026121900037`, T8 P10): its `down` drops the campaign definers and restores the 0032 guard. It is refused while a back-office campaign exists, the seed left SCHEDULED, or a role set of a
 * campaign capability was ever changed (the `down` raises the same conditions). Counts only.
 */
export const CHECK_0037_QUERIES = [
  ...CHECK_0032_QUERIES.filter(([name]) => name !== 'ORDERS_UNDER_OTHER_CAMPAIGNS'),
  [
    'CAMPAIGN_CAPABILITY_CHANGES',
    "SELECT count(*) FROM ops.role_permission_change WHERE capability LIKE 'CAMPAIGN\\_%'",
  ],
];

function check0037(psql, database) {
  const hits = CHECK_0037_QUERIES.map(([name, sql]) => [name, Number(psql(database, sql))]).filter(
    ([, n]) => n > 0,
  );
  if (hits.length === 0) return undefined;
  return {
    code: 'ROLLBACK_PREFLIGHT_0037_CAMPAIGN_STATE_EXISTS',
    detail: hits.map(([name, n]) => `${name}=${n}`).join(', '),
  };
}

/** 0039 (`2026122300039`, T8 P13): its `down` drops the halt columns and the HALTED status. It is refused while a halted experiment exists (the `down` raises the same condition). Counts only. */
export const CHECK_0039_QUERIES = [
  ['HALTED_EXPERIMENTS', "SELECT count(*) FROM tel.product_experiment WHERE status = 'HALTED'"],
];

function check0039(psql, database) {
  const hits = CHECK_0039_QUERIES.map(([name, sql]) => [name, Number(psql(database, sql))]).filter(
    ([, n]) => n > 0,
  );
  if (hits.length === 0) return undefined;
  return {
    code: 'ROLLBACK_PREFLIGHT_0039_HALTED_EXPERIMENTS_EXIST',
    detail: hits.map(([name, n]) => `${name}=${n}`).join(', '),
  };
}

/**
 * 0040 (`2026122300040`, T8 P13): its `down` drops the pending re-acknowledgement of a corrected minor and narrows the close reasons and the resolution audit. It is refused while a student still owes the
 * notice an answer (the older schema would read them as a minor without an acknowledgement), while an order or an obligation says MINOR_REATTEST, and while the append-only audit holds a retry. Counts only.
 */
export const CHECK_0040_QUERIES = [
  [
    'PENDING_MINOR_REACK',
    'SELECT count(*) FROM identity.applicant WHERE minor_reack_required_at IS NOT NULL',
  ],
  ['MINOR_REATTEST_ORDERS', `SELECT count(*) FROM commerce."order" WHERE close_reason = 'MINOR_REATTEST'`],
  [
    'MINOR_REATTEST_OBLIGATIONS',
    "SELECT count(*) FROM commerce.settlement_obligation WHERE reason_code = 'MINOR_REATTEST'",
  ],
  [
    'RETRY_AUDIT_ROWS',
    "SELECT count(*) FROM commerce.settlement_resolution_audit WHERE action = 'RETRY_NOW'",
  ],
];

function check0040(psql, database) {
  const hits = CHECK_0040_QUERIES.map(([name, sql]) => [name, Number(psql(database, sql))]).filter(
    ([, n]) => n > 0,
  );
  if (hits.length === 0) return undefined;
  return {
    code: 'ROLLBACK_PREFLIGHT_0040_MINOR_CORRECTION_STATE_EXISTS',
    detail: hits.map(([name, n]) => `${name}=${n}`).join(', '),
  };
}

/** 0042: a refused step-up outlives its challenge; the older schema ties the two together, so its evidence would be deleted. */
function check0042(psql, database) {
  const n = Number(
    psql(
      database,
      `SELECT count(*) FROM ops.step_up_verification v WHERE v.verdict = 'FAIL' AND NOT EXISTS (SELECT 1 FROM ops.admin_webauthn_challenge c WHERE c.challenge_sha256 = v.challenge_sha256)`,
    ),
  );
  if (n === 0) return undefined;
  return {
    code: 'ROLLBACK_PREFLIGHT_0042_FAILED_STEP_UP_EVIDENCE_EXISTS',
    detail: `FAILED_STEP_UPS_WITHOUT_CHALLENGE=${n}`,
  };
}

/**
 * 0047: a restore that was not replayed or not confirmed is known only by its row; without it the older core would serve people who were erased. Its second section only puts back
 * the function of 0041 that ends an L0 holder, which nothing calls: nothing to refuse there.
 */
function check0047(psql, database) {
  const n = Number(
    psql(
      database,
      'SELECT count(*) FROM compliance.restore_window WHERE replayed_at IS NULL OR confirmed_at IS NULL',
    ),
  );
  if (n === 0) return undefined;
  return { code: 'ROLLBACK_PREFLIGHT_0047_RESTORE_IN_PROGRESS', detail: `UNFINISHED_RESTORES=${n}` };
}

/**
 * 0036, 0038, 0041, 0043, 0044, 0045 and 0046: a rollback of these has nothing to refuse, and says so by name. 0036 replaces functions and adds two indexes. 0038 adds `uq_order_open_cart` (a constraint, no data) and
 * `commerce.campaign_hold_signal` (a transient abuse signal the settlement audit deletes after 7 days; no order, price or seat is decided from history). 0041 adds
 * submissions and verifications that live 60 seconds at most in any decision: the evidence of a consumed step-up is `ops.admin_webauthn_assertion`, which the `down` keeps. 0043 adds one
 * function and tighter fences, and no data; 0044 fences only. 0045 adds fences and two columns that only say who raised a ticket and until when a page is owed: roll the core and the ops-api back first, the core's query names them. Its `down` dismisses an open ticket of the ops-api that has an open twin of the core.
 * 0046 drops a page record and job claims, which decide nothing but whether a page goes out again: `DOWN_0046_PAGE_RECORD` says how many do.
 */
const nothingToRefuse = () => undefined;

/** Migration version (the filename prefix) -> check. Every migration from 0034 on has an entry, `nothingToRefuse` included: `t8-p13-migration-registry.test.ts` fails on a missing one. */
export const PREFLIGHTS = {
  2026120700016: check0016,
  2026120800017: check0017,
  2026120800018: check0018,
  2026121000021: check0021,
  2026121000022: check0022,
  2026121200023: check0023,
  2026121200024: check0024,
  2026121400025: check0025,
  2026121400026: check0026,
  2026121500028: check0028,
  2026121700029: check0029,
  2026121700030: check0030,
  2026121800032: check0032,
  2026121800033: check0033,
  2026121900034: check0034,
  2026121900035: check0035,
  2026121900036: nothingToRefuse,
  2026121900037: check0037,
  2026121900038: nothingToRefuse,
  2026122300039: check0039,
  2026122300040: check0040,
  2026122400041: nothingToRefuse,
  2026122400042: check0042,
  2026122400043: nothingToRefuse,
  2026122400044: nothingToRefuse,
  2026122400045: nothingToRefuse,
  2026122500046: nothingToRefuse,
  2026122600047: check0047,
};

/** `undefined` when the rollback of `version` may proceed (no check registered, or the check passed). */
export function runPreflight(psql, database, version) {
  const check = PREFLIGHTS[version];
  return check === undefined ? undefined : check(psql, database);
}

/** The pages still owed for a ticket the ops-api moved: the older core never sends them (the 0045 down counts the same rows). */
const OWED_PAGES_0045_SQL = `SELECT count(*) FROM ops.discrepancy_ticket t
  WHERE t.tg_alert_sent_at IS NULL AND t.priority IN ('P0', 'P1') AND t.status <> 'OPEN' AND t.ops_moved_unpaged_at > now() - interval '24 hours'`;

/** The pages that went out while the ops-api held the ticket: only the record of 0046 knows them, so the older core sends them again (the 0046 down counts the same rows). */
const SENT_UNSTAMPED_0046_SQL = `SELECT count(*) FROM ops.ticket_page_sent p JOIN ops.discrepancy_ticket t ON t.id = p.ticket_id
  WHERE p.sent_at IS NOT NULL AND t.tg_alert_sent_at IS NULL`;

/** Migration version -> what its down takes with it. */
const NOTICES = {
  2026122400045: (count) => `0045 down drops ${count(OWED_PAGES_0045_SQL)} owed pages`,
  2026122500046: (count) =>
    `DOWN_0046_PAGE_RECORD SECURITY_DOWNGRADE: 0046 down forgets ${count(SENT_UNSTAMPED_0046_SQL)} sent pages, which go out again`,
  2026122600047: () =>
    '0047 down puts back the function of 0041 that ends an L0 holder, which nothing calls, and forgets the finished restores',
};

/** What a rollback that may proceed takes with it, for the operator to read before it runs; `undefined` when nothing needs saying. It refuses nothing: that is `runPreflight`. */
export function rollbackNotice(psql, database, version) {
  return NOTICES[version]?.((query) => Number(psql(database, query)));
}

/**
 * The 0034 down re-grants `app_core` to the ops-api login CLUSTER-wide while it runs (roles are shared by every database on a Postgres). A rollback of 0034, and `db:verify` (which rolls
 * everything back), therefore refuse to run against the shared compose Postgres: a half-finished run left the dev ops-api with its old rights. Allowed when `PG_CONTAINER` names a throwaway
 * container, on a CI runner (`CI=true`: an ephemeral stack) or with the explicit override `ALLOW_SHARED_ROLE_ROLLBACK=1`.
 */
export function mayRollBack0034(env = process.env) {
  const shared = env.PG_CONTAINER === undefined || env.PG_CONTAINER === '';
  return !shared || env.CI === 'true' || env.ALLOW_SHARED_ROLE_ROLLBACK === '1';
}

export function assertMayRollBack0034(env = process.env) {
  if (mayRollBack0034(env)) return;
  throw new Error(
    'ROLLBACK_0034_ON_SHARED_CLUSTER: rolling back 0034 (db:verify included) re-grants app_core to the ops-api login for EVERY database on the shared dev Postgres. ' +
      'Run it on a throwaway container (PG_PORT + PG_CONTAINER, see src/README.md), or set ALLOW_SHARED_ROLE_ROLLBACK=1 if you mean it.',
  );
}
