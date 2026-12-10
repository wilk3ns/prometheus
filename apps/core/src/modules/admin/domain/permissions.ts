import { ADMIN_ROLES, type AdminRole } from '@prometheus/contracts';

/**
 * THE canonical permission table of the admin plane (ENG-T6 section 6 item 1, G8): one row per route. It drives (1) the route registration and the
 * role middleware of the ops-api, (2) the step-up requirement, (3) the audit requirement, and (4) the exhaustive Route x 5-Role integration test,
 * which is GENERATED from this array. A route that is not in it cannot be registered; a row without a handler fails the boot. M-C2 appends the
 * M1-M8 routes here and nowhere else.
 *
 *   PUBLIC   the pre-session WebAuthn ceremony (anonymous by necessity; the assertion is the credential)
 *   SESSION  an `aud = 'ops'` WebAuthn session whose admin is ACTIVE and whose role is listed in `roles`
 *   mutation every mutation is audited: a row in the append-only zero-PII `ops.admin_audit_log`, written in the mutation's own transaction
 *   stepUp   the mutation additionally carries a WebAuthn assertion (<= 120 s, single use) over `sha256(canonical_json(payload))`; the payload
 *            field `targetField` must equal the path parameter `targetParam`, so a signature for one target never moves another
 */
export type AdminHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface StepUpBinding {
  readonly actionType: string;
  readonly targetField: string;
  readonly targetParam: string;
}

export interface AdminRouteDef {
  readonly id: string;
  readonly method: AdminHttpMethod;
  readonly path: string;
  readonly access: 'PUBLIC' | 'SESSION';
  readonly roles: readonly AdminRole[];
  readonly mutation: boolean;
  readonly stepUp?: StepUpBinding;
}

const EVERY_ROLE = ADMIN_ROLES;

export const ADMIN_ROUTES = [
  {
    id: 'AUTH_LOGIN_OPTIONS',
    method: 'POST',
    path: '/api/v1/admin/auth/login/options',
    access: 'PUBLIC',
    roles: [],
    mutation: false,
  },
  {
    id: 'AUTH_LOGIN_VERIFY',
    method: 'POST',
    path: '/api/v1/admin/auth/login/verify',
    access: 'PUBLIC',
    roles: [],
    mutation: false,
  },
  {
    id: 'AUTH_LOGOUT',
    method: 'POST',
    path: '/api/v1/admin/auth/logout',
    access: 'SESSION',
    roles: EVERY_ROLE,
    mutation: true,
  },
  {
    id: 'ME',
    method: 'GET',
    path: '/api/v1/admin/me',
    access: 'SESSION',
    roles: EVERY_ROLE,
    mutation: false,
  },
  {
    id: 'STEP_UP_OPTIONS',
    method: 'POST',
    path: '/api/v1/admin/step-up/options',
    access: 'SESSION',
    roles: EVERY_ROLE,
    mutation: false,
  },
  {
    // ENG-T6 section 6 item 1: human takeover is a step-up action. [ASSUMPTION] the roles that sit with a student's conversation
    // (docs/08 is not read by the studio): STUDENT_SUPPORT, plus the two supervising roles.
    id: 'APPLICANT_TAKEOVER',
    method: 'PUT',
    path: '/api/v1/admin/applicants/:applicantId/takeover',
    access: 'SESSION',
    roles: ['SUPER_ADMIN', 'OPS_MANAGER', 'STUDENT_SUPPORT'],
    mutation: true,
    stepUp: { actionType: 'HUMAN_TAKEOVER', targetField: 'applicant_id', targetParam: 'applicantId' },
  },
] as const satisfies readonly AdminRouteDef[];

export type AdminRouteId = (typeof ADMIN_ROUTES)[number]['id'];

export const routeKeyOf = (def: Pick<AdminRouteDef, 'method' | 'path'>): string =>
  `${def.method} ${def.path}`;

export function mayCall(def: Pick<AdminRouteDef, 'roles' | 'access'>, role: AdminRole): boolean {
  return def.access === 'PUBLIC' || def.roles.includes(role);
}

/** The step-up action types of the table and the roles that may perform each (the union over the routes that bind it). */
export function stepUpActions(
  table: readonly AdminRouteDef[] = ADMIN_ROUTES,
): ReadonlyMap<string, ReadonlySet<AdminRole>> {
  const out = new Map<string, Set<AdminRole>>();
  for (const def of table) {
    if (def.stepUp === undefined) continue;
    const roles = out.get(def.stepUp.actionType) ?? new Set<AdminRole>();
    for (const r of def.roles) roles.add(r);
    out.set(def.stepUp.actionType, roles);
  }
  return out;
}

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
    if (def.access === 'SESSION' && def.roles.length === 0)
      problems.push(`${key}: a session route names no role`);
    if (def.access === 'PUBLIC' && def.roles.length > 0) problems.push(`${key}: a public route names roles`);
    if (def.access === 'PUBLIC' && (def.mutation || def.stepUp !== undefined))
      problems.push(`${key}: a public route is neither audited mutation nor step-up`);
    if (def.stepUp !== undefined && !def.mutation) problems.push(`${key}: a step-up route is a mutation`);
    if (def.method === 'GET' && def.mutation) problems.push(`${key}: GET is never a mutation`);
    if (def.method !== 'GET' && def.access === 'SESSION' && !def.mutation && !def.id.endsWith('_OPTIONS'))
      problems.push(
        `${key}: a non-GET session route must be an audited mutation (or a ceremony *_OPTIONS read)`,
      );
  }
  return problems;
}
