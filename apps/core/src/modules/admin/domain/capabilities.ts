import {
  ADMIN_ROLES,
  STEP_UP_ACTIONS,
  WIKI_WRITER_CEILING,
  type AdminRole,
  type StepUpActionName,
} from '@prometheus/contracts';

/**
 * The capability catalogue of the admin plane (architect RBAC-CONFIGURABLE revision 2, section R and section 4): the 58 capabilities whose role sets the
 * founder may adjust in `ops.role_permission`, each with the roles it STARTS with (the docs/08 seed) and the CEILING (the roles it may ever be granted to).
 * Pure: no I/O. The database holds the live role sets; this module is the code's copy of the seed and the locks, and the boot check refuses to start a
 * service whose database disagrees with it (`catalogueDrift`).
 *
 * A capability is either a STEP-UP ACTION (one entry of `STEP_UP_ACTIONS`, or a name a later milestone adds there) or a group of NON-step-up ROUTES.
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
  L10: 'approving or cancelling a price list, and deciding a price campaign, is SUPER_ADMIN only (the price of the product)',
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
  PRICE_SET_APPROVE: ['L10'],
  PRICE_SET_CANCEL: ['L10'],
  CAMPAIGN_REJECT: ['L10'],
  CAMPAIGN_APPROVE: ['L10'],
  CAMPAIGN_CANCEL: ['L10'],
  CAMPAIGN_END: ['L10'],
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
 * The step-up actions whose payloads, handlers and routes belong to a later milestone. Empty since M-C3 part 4: the last one, DOC_OVERRIDE, defines its payload in
 * `STEP_UP_ACTIONS` and has its route. The list stays as the seam a future milestone uses (a name must move out of it the moment `STEP_UP_ACTIONS` defines it: a unit test
 * refuses an overlap).
 */
export const PENDING_STEP_UP_CAPABILITIES: readonly CapabilityEntry[] = [];

/** The groups of NON-step-up routes (ceremony rows excluded). The route ids that name them land with their routes (M-C2b). */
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
  // T7 M-0.2 (migration 0026): the safe-slot experiments of the Observatory (M8 zone 5) and the daily channel spend CB-03 reads (M6)
  entry('EXPERIMENT_WORK', 'ROUTE', SUPER_OPS),
  entry('CHANNEL_SPEND_WORK', 'ROUTE', ['FINANCE_ANALYST', 'OPS_MANAGER', 'SUPER_ADMIN']),
  // T7 M-P (migration 0028, ADR-S-T7-23): the price lists. Finance proposes (PRICE_CATALOG_WORK), reads are shared with Ops; approving and cancelling are step-up actions of SUPER_ADMIN only
  entry('PRICE_CATALOG_READ', 'ROUTE', ['FINANCE_ANALYST', 'OPS_MANAGER', 'SUPER_ADMIN']),
  entry('PRICE_CATALOG_WORK', 'ROUTE', ['FINANCE_ANALYST', 'SUPER_ADMIN']),
  // T8 P10 (migration 0037, ADR-S-T8-10): the price campaigns. Reads are shared with Ops; Finance proposes and withdraws; the four decisions are step-up actions of SUPER_ADMIN only
  entry('CAMPAIGN_READ', 'ROUTE', ['FINANCE_ANALYST', 'OPS_MANAGER', 'SUPER_ADMIN']),
  entry('CAMPAIGN_PROPOSE', 'ROUTE', ['FINANCE_ANALYST', 'SUPER_ADMIN']),
  entry('CAMPAIGN_WITHDRAW', 'ROUTE', ['FINANCE_ANALYST', 'SUPER_ADMIN']),
];

/**
 * The capabilities no route of the table names YET, each with the milestone that adds its route (deviation #7: a catalogue entry without a route is a decision, not a
 * leftover). Empty since M-C3 part 4b: M7 and M8 landed the last six, so every one of the capabilities gates a route (58 since T8 P10). A unit test pins it empty AND requires it to be EXACTLY
 * the catalogue minus the capabilities the table names: a capability that gains a catalogue entry before its route must be listed here with its milestone, and a route that
 * disappears cannot leave its capability silently ungated.
 */
export const CAPABILITIES_WITHOUT_ROUTE_YET: Readonly<Record<string, string>> = {};

/** The capabilities, sorted by key (the order the database boot read uses). */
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
 * Who decides a staff-created manual refund (docs/08 L57, narrowed by finance U-7 on 2026-12-13): the rule and its ceilings are PURE contract code
 * (`@prometheus/contracts` money-caps), mirrored by `commerce.refund_approve_core`; the admin plane only re-exports the name it asks it by.
 */
export { selfApproval, type SelfApproval } from '@prometheus/contracts';
