import {
  ADMIN_ROLES,
  STEP_UP_ACTIONS,
  WIKI_WRITER_CEILING,
  type AdminRole,
  type StepUpActionName,
} from '@prometheus/contracts';

/**
 * The capability catalogue of the admin plane (architect RBAC-CONFIGURABLE revision 2, section R and section 4): the 45 capabilities whose role sets the
 * founder may adjust in `ops.role_permission`, each with the roles it STARTS with (the docs/08 seed) and the CEILING (the roles it may ever be granted to).
 * Pure: no I/O. The database holds the live role sets; this module is the code's copy of the seed and the locks, and the boot check refuses to start a
 * service whose database disagrees with it (`catalogueDrift`).
 *
 * A capability is either a STEP-UP ACTION (27: one entry of `STEP_UP_ACTIONS`, or a name a later milestone adds there) or a group of NON-step-up ROUTES (18).
 * Ceremony routes (login, logout, `/me`, step-up options) are open to any session and are not capabilities.
 */
export type CapabilityKind = 'STEP_UP_ACTION' | 'ROUTE';

/**
 * The locks of the founder addendum. L1 (raw export is DENY_ALL) and L2 (step-up stays required) hold by construction (no `EXPORT_RAW` row can exist and the
 * table stores only role sets); L5 (system refunds always queue) is hard-coded in `commerce.refund_approve_core`. The rest bind a capability's ceiling.
 */
export const LOCKS = {
  L1: 'the raw export has no capability: it is DENY_ALL',
  L2: 'a step-up stays required: the table stores role sets only',
  L3: 'break-glass and Art. 9 reads are for SUPER_ADMIN and OPS_MANAGER only',
  L4: 'SUPER_ADMIN is in every role set',
  L5: 'a system-created refund request always queues for an approver',
  L6: 'only SUPER_ADMIN changes the permission table',
  L7: 'the Wiki actions are for SUPER_ADMIN, OPS_MANAGER and WIKI_EDITOR (the receipt CHECK)',
  L8: 'the Looking Glass full reads (no k>=5 view) are for SUPER_ADMIN and OPS_MANAGER',
  L9: 'the crawler allow-list is SUPER_ADMIN only (SSRF and phishing boundary)',
} as const;
export type LockId = keyof typeof LOCKS;

export interface CapabilityEntry {
  readonly key: string;
  readonly kind: CapabilityKind;
  /** Canonical (sorted, unique) and the seed of `ops.role_permission.roles` and `.default_roles`. */
  readonly defaultRoles: readonly AdminRole[];
  /** Canonical; the roles the capability may ever be granted to. */
  readonly ceiling: readonly AdminRole[];
  /** The locks that narrow this capability's ceiling (L4 binds every capability and is not listed). */
  readonly locks: readonly LockId[];
}

/** The canonical form the database stores (`ops.canon_roles`): unique, in code-point order. */
export const canonRoles = (roles: readonly AdminRole[]): readonly AdminRole[] =>
  [...new Set(roles)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

const ALL = canonRoles(ADMIN_ROLES);
const SUPER = ['SUPER_ADMIN'] as const satisfies readonly AdminRole[];
const SUPER_OPS = canonRoles(['SUPER_ADMIN', 'OPS_MANAGER']);
const WIKI = canonRoles(WIKI_WRITER_CEILING);

const entry = (
  key: string,
  kind: CapabilityKind,
  defaultRoles: readonly AdminRole[],
  ceiling: readonly AdminRole[] = ALL,
  locks: readonly LockId[] = [],
): CapabilityEntry => ({
  key,
  kind,
  defaultRoles: canonRoles(defaultRoles),
  ceiling: canonRoles(ceiling),
  locks,
});

/** The step-up actions `STEP_UP_ACTIONS` already defines: roles and ceiling come from THAT object (one definition), the locks from the table below. */
const LOCKS_OF_ACTION: Readonly<Record<string, readonly LockId[]>> = {
  WIKI_HUMAN_EDIT: ['L7'],
  WIKI_UNQUARANTINE: ['L7'],
  WIKI_SCHEMA_DECISION: ['L7'],
  WIKI_DISPLAY_NAMES_EDIT: ['L7'],
  WIKI_MANUAL_QUARANTINE: ['L7'],
  WIKI_ALLOWLIST_UPSERT: ['L7', 'L9'],
  WIKI_CRAWL_TARGET_UPSERT: ['L7'],
  WIKI_CRAWL_TRIGGER: ['L7'],
  WIKI_SEASONAL_BUILD: ['L7'],
  BREAK_GLASS_APPLICANT_PII: ['L3'],
  BREAK_GLASS_DOCUMENT: ['L3'],
  ROLE_PERMISSION_SET: ['L6'],
  ROLE_PERMISSIONS_RESET: ['L6'],
};

const DEFINED_ACTIONS: readonly CapabilityEntry[] = (Object.keys(STEP_UP_ACTIONS) as StepUpActionName[]).map(
  (name) =>
    entry(
      name,
      'STEP_UP_ACTION',
      STEP_UP_ACTIONS[name].defaultRoles,
      STEP_UP_ACTIONS[name].ceiling,
      LOCKS_OF_ACTION[name] ?? [],
    ),
);

/**
 * The step-up actions whose payloads, handlers and routes belong to a later milestone (the M2 / M3 economics and override endpoints, ENG-T6 section 6).
 * Their role sets are already live in the database seed, so the catalogue carries them now; a name must move out of this list the moment `STEP_UP_ACTIONS`
 * defines it (a unit test refuses an overlap).
 */
export const PENDING_STEP_UP_CAPABILITIES: readonly CapabilityEntry[] = [
  entry('MANUAL_REFUND_REQUEST', 'STEP_UP_ACTION', ['OPS_MANAGER', 'STUDENT_SUPPORT', 'SUPER_ADMIN']),
  entry('DOC_OVERRIDE', 'STEP_UP_ACTION', ['OPS_MANAGER', 'STUDENT_SUPPORT', 'SUPER_ADMIN']),
  entry('SIBLING_CARD_OVERRIDE', 'STEP_UP_ACTION', SUPER_OPS),
  entry('PROMO_MINT', 'STEP_UP_ACTION', SUPER_OPS),
];

/** The 18 groups of NON-step-up routes (ceremony rows excluded). The route ids that name them land with their routes (M-C2b). */
export const ROUTE_CAPABILITIES: readonly CapabilityEntry[] = [
  entry('REFUND_LEDGER_READ', 'ROUTE', ['FINANCE_ANALYST', 'OPS_MANAGER', 'SUPER_ADMIN']),
  entry('APPLICANT_360_READ', 'ROUTE', ['OPS_MANAGER', 'STUDENT_SUPPORT', 'SUPER_ADMIN']),
  entry('DOCUMENT_BREAK_GLASS_READ', 'ROUTE', SUPER_OPS, SUPER_OPS, ['L3']),
  entry('INBOX_READ', 'ROUTE', ['OPS_MANAGER', 'STUDENT_SUPPORT', 'SUPER_ADMIN', 'WIKI_EDITOR']),
  entry('INBOX_WORK', 'ROUTE', ['OPS_MANAGER', 'STUDENT_SUPPORT', 'SUPER_ADMIN', 'WIKI_EDITOR']),
  entry('LG_AGGREGATE_READ', 'ROUTE', ALL),
  entry('LG_FULL_READ', 'ROUTE', SUPER_OPS, SUPER_OPS, ['L8']),
  entry('LG_LOOP_WORK', 'ROUTE', SUPER_OPS),
  entry('OBS_CORE_READ', 'ROUTE', ['FINANCE_ANALYST', 'OPS_MANAGER', 'STUDENT_SUPPORT', 'SUPER_ADMIN']),
  entry('OBS_FINANCE_READ', 'ROUTE', ['FINANCE_ANALYST', 'OPS_MANAGER', 'SUPER_ADMIN']),
  entry('APPLICANT_MESSAGE_SEND', 'ROUTE', ['OPS_MANAGER', 'STUDENT_SUPPORT', 'SUPER_ADMIN']),
  entry('APPLICATION_OPS_WORK', 'ROUTE', SUPER_OPS),
  entry('TELEMETRY_READ', 'ROUTE', ALL),
  entry('AUDIT_LOG_READ', 'ROUTE', ['FINANCE_ANALYST', 'OPS_MANAGER', 'SUPER_ADMIN']),
  entry('PORTALS_HEALTH_READ', 'ROUTE', ['OPS_MANAGER', 'STUDENT_SUPPORT', 'SUPER_ADMIN']),
  entry('WIKI_STUDIO_READ', 'ROUTE', WIKI),
  entry('WIKI_CRAWLER_READ', 'ROUTE', WIKI),
  entry('ROLE_PERMISSIONS_READ', 'ROUTE', SUPER),
];

/**
 * The capabilities no route of the table names YET, each with the milestone that adds its route (deviation #7: a catalogue entry without a route is a decision, not a
 * leftover). A unit test requires this list to be EXACTLY the catalogue minus the capabilities the table names: a route that lands removes its entry here, and a route
 * that disappears cannot leave its capability silently ungated.
 */
export const CAPABILITIES_WITHOUT_ROUTE_YET: Readonly<Record<string, string>> = {
  MANUAL_REFUND_REQUEST: 'M2/M6 economics endpoints (POST /admin/orders/:id/refund)',
  PROFILE_CORRECTION:
    'M3 manual resolution (the API wrapper api_correct_applicant_profile exists, 0020; the route is M3)',
  ORDER_PII_REDACT: 'M2/M6 economics endpoints (the API wrapper exists, 0020; the route is M2/M6)',
  OPS_MAIL_RESEND: 'M2/M6 economics endpoints (the API wrapper exists, 0020; the route is M2/M6)',
  FEEDBACK_COMMENT_REDACT: 'M7 Looking Glass readers (the API wrapper exists, 0020; the route is M7)',
  DOC_OVERRIDE: 'M3 manual resolution (POST /admin/documents/:docId/override)',
  SIBLING_CARD_OVERRIDE: 'M2/M6 economics endpoints (POST /admin/orders/:orderId/resolve-sibling-hold)',
  PROMO_MINT: 'M2/M6 economics endpoints (POST /admin/promos)',
  BREAKER_CLEAR:
    'M2/M6 economics endpoints (the WF-15 breaker clear); the database half (clear_breaker with its step-up proof) is migration 0022',
  APPLICANT_360_READ: 'M3 break-glass pipeline (GET /admin/applicants/:id/360)',
  DOCUMENT_BREAK_GLASS_READ: 'M3 break-glass pipeline (GET /admin/documents/:docId/break-glass)',
  BREAK_GLASS_APPLICANT_PII: 'M3 break-glass pipeline (POST /admin/applicants/:id/pii-reveal)',
  BREAK_GLASS_DOCUMENT: 'M3 break-glass pipeline (POST /admin/documents/:docId/break-glass)',
  SETTLEMENT_RESOLVE: 'M-C2b resolver adapter (POST /admin/settlement-obligations/:obligationId/resolve)',
  INBOX_READ: 'M1 read port (GET /admin/overview, /admin/discrepancies)',
  INBOX_WORK: 'M1 read port (POST /admin/discrepancies/:ticketId/{claim,resolve,dismiss})',
  LG_AGGREGATE_READ: 'M7 Looking Glass readers',
  LG_FULL_READ: 'M7 Looking Glass readers',
  LG_LOOP_WORK: 'M7 Looking Glass readers',
  OBS_CORE_READ: 'M8 Attention Observatory readers',
  OBS_FINANCE_READ: 'M8 Attention Observatory readers',
  APPLICANT_MESSAGE_SEND: 'M3 manual resolution (POST /admin/applicants/:id/messages)',
  APPLICATION_OPS_WORK: 'M3 manual resolution (POST /admin/applications/:id/...)',
  TELEMETRY_READ: 'M2/M6 economics endpoints (GET /admin/telemetry/ai)',
  AUDIT_LOG_READ: 'M2/M6 economics endpoints (GET /admin/audit-log)',
  PORTALS_HEALTH_READ: 'M4/M5 portal health (GET /admin/portals/health)',
};

/** The 45 capabilities, sorted by key (the order the database boot read uses). */
export const CAPABILITY_CATALOGUE: readonly CapabilityEntry[] = [
  ...DEFINED_ACTIONS,
  ...PENDING_STEP_UP_CAPABILITIES,
  ...ROUTE_CAPABILITIES,
].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

/** The capabilities a role holds on a database that still has the seed (the expectation of the generated route x role tests, and nothing else: the live set is read from the database). */
export const defaultCapabilitiesOf = (role: AdminRole): ReadonlySet<string> =>
  new Set(CAPABILITY_CATALOGUE.filter((c) => c.defaultRoles.includes(role)).map((c) => c.key));

export const capabilityByKey = (key: string): CapabilityEntry | undefined =>
  CAPABILITY_CATALOGUE.find((c) => c.key === key);

/**
 * The locks a proposed role set would break for `entry` (empty = allowed): a role outside the ceiling breaks every lock that narrows it, a missing
 * SUPER_ADMIN breaks L4. The database enforces the same (`chk_rp_*` and the definers); this is the preflight answer, so a refused edit never stores a challenge.
 */
export function permissionChangeViolations(
  entry: CapabilityEntry,
  roles: readonly AdminRole[],
): readonly LockId[] {
  const broken = new Set<LockId>();
  if (!roles.includes('SUPER_ADMIN')) broken.add('L4');
  if (roles.some((r) => !entry.ceiling.includes(r))) for (const lock of entry.locks) broken.add(lock);
  return [...broken].sort();
}

/** What the database holds for one capability (the boot read of `ops.role_permission`). */
export interface CapabilityRow {
  readonly capability: string;
  readonly kind: string;
  readonly defaultRoles: readonly string[];
  readonly ceiling: readonly string[];
}

const same = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/** Every disagreement between the database and the code's catalogue (empty = they agree): a missing, an extra or a differing capability. */
export function catalogueDrift(
  rows: readonly CapabilityRow[],
  catalogue: readonly CapabilityEntry[] = CAPABILITY_CATALOGUE,
): string[] {
  const problems: string[] = [];
  const byKey = new Map(rows.map((r) => [r.capability, r]));
  for (const want of catalogue) {
    const have = byKey.get(want.key);
    if (have === undefined) problems.push(`${want.key}: missing in the database`);
    else if (have.kind !== want.kind) problems.push(`${want.key}: kind ${have.kind} <> ${want.kind}`);
    else if (!same(have.defaultRoles, want.defaultRoles)) problems.push(`${want.key}: default_roles differ`);
    else if (!same(have.ceiling, want.ceiling)) problems.push(`${want.key}: ceiling differs`);
  }
  for (const row of rows)
    if (!catalogue.some((c) => c.key === row.capability))
      problems.push(`${row.capability}: not in the catalogue`);
  return problems;
}

/**
 * Who decides a staff-created manual refund (docs/08 L57): SUPER_ADMIN always; another role only when it holds REFUND_APPROVE AND the amount is within
 * its cap; otherwise the request queues for an approver. Over-cap and no-capability are different answers (the first is a cap, the second a role).
 */
export type SelfApproval = 'SELF' | 'CAP_EXCEEDED' | 'ROLE_REQUEST_ONLY';
export function selfApproval(input: {
  readonly isSuperAdmin: boolean;
  readonly holdsRefundApprove: boolean;
  readonly amountCents: number;
  readonly capCents: number;
}): SelfApproval {
  if (input.isSuperAdmin) return 'SELF';
  if (!input.holdsRefundApprove) return 'ROLE_REQUEST_ONLY';
  return input.amountCents <= input.capCents ? 'SELF' : 'CAP_EXCEEDED';
}
