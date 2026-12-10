import { isStepUpAction, type AdminRole, type StepUpActionName } from '@prometheus/contracts';
import { capabilityByKey } from './capabilities.js';

/**
 * THE canonical permission table of the admin plane (ENG-T6 section 6 item 1, G8; architect M-C1 C1 section 2.3, table v2.4): one row per route. It
 * drives (1) the route registration and the role middleware of the ops-api, (2) the step-up requirement, (3) the audit requirement, and (4) the
 * exhaustive Route x 5-Role integration test, which is GENERATED from this array. A route that is not in it cannot be registered; a row without a
 * handler of its own kind fails the boot. M-C2b appends the M1-M8 routes here and nowhere else.
 *
 *   access  PUBLIC     the pre-session WebAuthn ceremony (anonymous by necessity; the assertion is the credential)
 *           SESSION    an `aud = 'ops'` WebAuthn session whose admin is ACTIVE and whose role currently holds the row's CAPABILITY (below)
 *           DENY_ALL   401 for an anonymous caller, then 403 `denyCode` for EVERY role (a route that exists to say no, e.g. a raw export)
 *   kind    CEREMONY   the WebAuthn / session ceremony itself (allow-listed ids); READ a query; MUTATION an audited change
 *   capability  WHO may call a route is not written here: a row names a capability of `ops.role_permission` (the founder adjusts its role set inside the
 *           ceiling of the capability catalogue, `capabilities.ts`) and the gate asks the LIVE set of the caller's role. A step-up row's capability IS its
 *           action; a READ names a route capability; the three ceremony rows (`ANY_SESSION_IDS`) are open to every session.
 *   stepUp  the mutation additionally carries a WebAuthn assertion (<= 120 s, single use) over `sha256(canonical_json(payload))`; every `targets`
 *           entry binds a payload field to a path parameter, so a signature for one target never moves another.
 *   readAudit / disclosure / grant / rowPolicy  the read-side rules of M-C2b (audited drill-downs, k >= 5 views, break-glass grants, Art. 9 rows);
 *           the table states them and `tableViolations` checks their shape; a row that uses `grant` or `rowPolicy` is refused at registration until
 *           the break-glass pipeline lands.
 */
export type AdminHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export type Disclosure = 'FULL' | 'K5' | 'K5_NO_PII';
export type RouteKind = 'CEREMONY' | 'READ' | 'MUTATION';

export interface StepUpTarget {
  /** The payload field... */
  readonly field: string;
  /** ...that must equal this path parameter. */
  readonly param: string;
}

export interface StepUpBinding {
  readonly action: StepUpActionName;
  readonly targets: readonly StepUpTarget[];
}

export interface AdminRouteDef {
  readonly id: string;
  readonly method: AdminHttpMethod;
  readonly path: string;
  readonly access: 'PUBLIC' | 'SESSION' | 'DENY_ALL';
  /** Required iff `access = 'DENY_ALL'`. */
  readonly denyCode?: 'RAW_EXPORT_FORBIDDEN';
  /** The route capability of a SESSION row that is neither a step-up row nor one of `ANY_SESSION_IDS`. */
  readonly capability?: string;
  readonly kind: RouteKind;
  readonly stepUp?: StepUpBinding;
  /** Required on a READ. */
  readonly readAudit?: 'NEVER' | 'FULL_ONLY' | 'ALWAYS';
  /** Keys set-equal to the capability's ceiling when present (the disclosure of a role is fixed in code: the founder decides who may call, the code what each role sees). */
  readonly disclosure?: Readonly<Partial<Record<AdminRole, Disclosure>>>;
  /** A READ precondition: a live `ops.break_glass_grant` for (me, target). */
  readonly grant?: 'APPLICANT_PII' | 'DOCUMENT';
  /** A domain predicate id, evaluated in the transaction; 403 on deny. */
  readonly rowPolicy?: 'ART9_MEDICAL_SUPER_OPS';
}

/** The session rows that name no capability: every ACTIVE session may call them (the ceremony itself and `/me`). */
export const ANY_SESSION_IDS: readonly string[] = ['AUTH_LOGOUT', 'ME', 'STEP_UP_OPTIONS'];

/** The ceremony rows: the only ones that may be `kind: 'CEREMONY'`. */
export const CEREMONY_IDS: readonly string[] = [
  'AUTH_LOGIN_OPTIONS',
  'AUTH_LOGIN_VERIFY',
  'AUTH_LOGOUT',
  'STEP_UP_OPTIONS',
];

export const ADMIN_ROUTES = [
  {
    id: 'AUTH_LOGIN_OPTIONS',
    method: 'POST',
    path: '/api/v1/admin/auth/login/options',
    access: 'PUBLIC',
    kind: 'CEREMONY',
  },
  {
    id: 'AUTH_LOGIN_VERIFY',
    method: 'POST',
    path: '/api/v1/admin/auth/login/verify',
    access: 'PUBLIC',
    kind: 'CEREMONY',
  },
  {
    // a logout keeps its own audit row (the handler writes it in the same transaction as the revocation)
    id: 'AUTH_LOGOUT',
    method: 'POST',
    path: '/api/v1/admin/auth/logout',
    access: 'SESSION',
    kind: 'CEREMONY',
  },
  {
    id: 'ME',
    method: 'GET',
    path: '/api/v1/admin/me',
    access: 'SESSION',
    kind: 'READ',
    readAudit: 'NEVER',
  },
  {
    id: 'STEP_UP_OPTIONS',
    method: 'POST',
    path: '/api/v1/admin/step-up/options',
    access: 'SESSION',
    kind: 'CEREMONY',
  },
  {
    // ENG-T6 section 6 M3 (architect M-C1 C1 A-5)
    id: 'APPLICANT_HUMAN_TAKEOVER',
    method: 'POST',
    path: '/api/v1/admin/applicants/:applicantId/human-takeover',
    access: 'SESSION',
    kind: 'MUTATION',
    stepUp: { action: 'HUMAN_TAKEOVER', targets: [{ field: 'applicant_id', param: 'applicantId' }] },
  },
  {
    // the approval queue: ids, category, amounts and ages only (no PII), so it is not an audited read
    id: 'REFUND_REQUESTS_LIST',
    method: 'GET',
    path: '/api/v1/admin/refund-requests',
    access: 'SESSION',
    capability: 'REFUND_LEDGER_READ',
    kind: 'READ',
    readAudit: 'NEVER',
  },
  {
    id: 'REFUND_REQUEST_APPROVE',
    method: 'POST',
    path: '/api/v1/admin/refund-requests/:requestId/approve',
    access: 'SESSION',
    kind: 'MUTATION',
    stepUp: { action: 'REFUND_APPROVE', targets: [{ field: 'request_id', param: 'requestId' }] },
  },
  {
    // a raw export of student data is refused for every role (security/01); the row exists so that the refusal is a tested, audited-by-metric fact
    // ENG-T6 section 6 M7/M8 and G7: the path is the observatory's
    id: 'EXPORT_RAW',
    method: 'GET',
    path: '/api/v1/admin/observatory/export-raw',
    access: 'DENY_ALL',
    denyCode: 'RAW_EXPORT_FORBIDDEN',
    kind: 'READ',
    readAudit: 'NEVER',
  },
] as const satisfies readonly AdminRouteDef[];

export type AdminRouteId = (typeof ADMIN_ROUTES)[number]['id'];

export const routeKeyOf = (def: Pick<AdminRouteDef, 'method' | 'path'>): string =>
  `${def.method} ${def.path}`;

/** The capability a row is gated by: its step-up action, else its route capability; `null` for the rows every session may call and the PUBLIC / DENY_ALL ones. */
export const capabilityOf = (def: Pick<AdminRouteDef, 'stepUp' | 'capability'>): string | null =>
  def.stepUp?.action ?? def.capability ?? null;

/** What the role gate needs of the caller: the capabilities its role holds RIGHT NOW (loaded with the session row on every request). */
export interface CapabilityHolder {
  readonly capabilities: ReadonlySet<string>;
}

export function mayCall(
  def: Pick<AdminRouteDef, 'access' | 'stepUp' | 'capability'>,
  principal: CapabilityHolder,
): boolean {
  if (def.access === 'DENY_ALL') return false;
  if (def.access === 'PUBLIC') return true;
  const capability = capabilityOf(def);
  return capability === null || principal.capabilities.has(capability);
}

const pathParamsOf = (path: string): string[] =>
  [...path.matchAll(/:([A-Za-z][A-Za-z0-9]*)/g)].map((m) => m[1] ?? '');

const sameSet = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((x) => b.includes(x));

/** Structural rules of the table; a violation is a programming error that fails the boot and the unit suite. */
export function tableViolations(table: readonly AdminRouteDef[]): string[] {
  const problems: string[] = [];
  const seenIds = new Set<string>();
  const seenKeys = new Set<string>();
  for (const def of table) {
    if (seenIds.has(def.id)) problems.push(`${def.id}: duplicate id`);
    seenIds.add(def.id);
    const key = routeKeyOf(def);
    if (seenKeys.has(key)) problems.push(`${key}: duplicate route`);
    seenKeys.add(key);
    if (!def.path.startsWith('/api/v1/admin/')) problems.push(`${key}: outside /api/v1/admin/`);
    const capability = capabilityOf(def);
    if (def.access === 'SESSION' && capability === null && !ANY_SESSION_IDS.includes(def.id))
      problems.push(`${key}: a session route names a capability or is one of the open ceremony rows`);
    if (def.access === 'SESSION' && capability !== null && ANY_SESSION_IDS.includes(def.id))
      problems.push(`${key}: ${def.id} is open to every session and names no capability`);
    if (def.access !== 'SESSION' && capability !== null)
      problems.push(`${key}: a ${def.access} route names a capability`);
    if (def.stepUp !== undefined && def.capability !== undefined)
      problems.push(`${key}: a step-up row's capability is its action`);
    if (def.capability !== undefined) {
      const known = capabilityByKey(def.capability);
      if (known === undefined) problems.push(`${key}: unknown capability ${def.capability}`);
      else if (known.kind !== 'ROUTE')
        problems.push(`${key}: ${def.capability} is a step-up action, not a route capability`);
    }
    if ((def.access === 'DENY_ALL') !== (def.denyCode !== undefined))
      problems.push(`${key}: denyCode is required exactly when access is DENY_ALL`);
    if (def.access !== 'SESSION' && (def.kind === 'MUTATION' || def.stepUp !== undefined))
      problems.push(`${key}: only a session route may be a mutation or a step-up`);
    if (def.kind === 'CEREMONY' && !CEREMONY_IDS.includes(def.id))
      problems.push(`${key}: ${def.id} is not an allow-listed ceremony`);
    if (CEREMONY_IDS.includes(def.id) && def.kind !== 'CEREMONY')
      problems.push(`${key}: ${def.id} is a ceremony row`);
    if (def.kind === 'MUTATION' && def.method === 'GET') problems.push(`${key}: a mutation is never a GET`);
    if (def.kind === 'READ' && def.method !== 'GET') problems.push(`${key}: a read is a GET`);
    if (def.stepUp !== undefined && def.kind !== 'MUTATION')
      problems.push(`${key}: a step-up route is a mutation`);
    if (def.kind === 'READ' && def.readAudit === undefined)
      problems.push(`${key}: a read states its readAudit`);
    if (def.kind !== 'READ' && def.readAudit !== undefined)
      problems.push(`${key}: only a read states readAudit`);
    if (def.disclosure !== undefined) {
      const ceiling = capability === null ? undefined : capabilityByKey(capability)?.ceiling;
      if (ceiling === undefined || !sameSet(Object.keys(def.disclosure), ceiling))
        problems.push(`${key}: disclosure keys must be exactly the ceiling of the capability`);
    }
    if (def.grant !== undefined && (def.kind !== 'READ' || def.readAudit !== 'ALWAYS'))
      problems.push(`${key}: a grant needs a READ with readAudit ALWAYS`);
    if (def.stepUp !== undefined) {
      const action = def.stepUp.action;
      if (!isStepUpAction(action)) problems.push(`${key}: unknown step-up action ${String(action)}`);
      else if (capabilityByKey(action)?.kind !== 'STEP_UP_ACTION')
        problems.push(`${key}: ${action} is not a step-up capability of the catalogue`);
      const params = pathParamsOf(def.path);
      const bound = def.stepUp.targets.map((t) => t.param);
      if (!sameSet(params, bound))
        problems.push(`${key}: step-up targets must bind exactly the path parameters`);
    }
  }
  return problems;
}
