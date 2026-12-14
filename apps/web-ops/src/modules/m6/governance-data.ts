import { apiPath, type ApiPath } from '@prometheus/api-client';
import { infiniteQueryOptions, queryOptions } from '@tanstack/preact-query';
import { api } from '../../api';

/**
 * The audit log and the founder-adjustable permission table as the ops-api serves them (apps/core/src/modules/admin `http/routes-economics.ts`
 * AUDIT_LOG_LIST, `app/role-permission-service.ts`). What a role reads of the log is the server's scope (`AUDIT_LOG_BY_ROLE`: Finance the money
 * actions only).
 */
export interface AuditEntry {
  readonly id: number;
  readonly event_uuid: string;
  readonly admin_user_id: string | null;
  readonly admin_role: string | null;
  readonly action: string;
  readonly target_type: string;
  readonly target_id: string;
  readonly before: unknown;
  readonly after: unknown;
  readonly reason: string | null;
  readonly created_at: string;
}

export interface AuditPage {
  readonly entries: readonly AuditEntry[];
  readonly next_before_id: number | null;
}

export const AUDIT_PAGE = 50;

const auditPath = (before: number | null): ApiPath =>
  before === null
    ? apiPath`/api/v1/admin/audit-log?limit=${AUDIT_PAGE}`
    : apiPath`/api/v1/admin/audit-log?limit=${AUDIT_PAGE}&before_id=${before}`;

export const auditQuery = infiniteQueryOptions({
  queryKey: ['m6', 'audit'] as const,
  initialPageParam: null as number | null,
  queryFn: ({ pageParam, signal }) => api.get<AuditPage>(auditPath(pageParam), { signal }),
  getNextPageParam: (last) => last.next_before_id,
});

/** The five roles in the database's canonical order (`ops.canon_roles`: code-point order); `test/mc3.test.tsx` pins it to the contracts. */
export const CANON_ROLES = [
  'FINANCE_ANALYST',
  'OPS_MANAGER',
  'STUDENT_SUPPORT',
  'SUPER_ADMIN',
  'WIKI_EDITOR',
] as const;
export type Role = (typeof CANON_ROLES)[number];

export interface PermissionRow {
  readonly capability: string;
  readonly kind: 'STEP_UP_ACTION' | 'ROUTE';
  readonly roles: readonly Role[];
  readonly default_roles: readonly Role[];
  readonly ceiling: readonly Role[];
  readonly locks: readonly string[];
  readonly version: number;
  readonly updated_at: string;
  readonly updated_by_admin_id: string | null;
  readonly routes: readonly string[];
  readonly disclosure: Readonly<Record<string, string>> | null;
}

export interface PermissionTable {
  readonly epoch: number;
  readonly capabilities: readonly PermissionRow[];
}

export const permissionsQuery = queryOptions({
  queryKey: ['m6', 'roles'] as const,
  queryFn: ({ signal }) => api.get<PermissionTable>(apiPath`/api/v1/admin/role-permissions`, { signal }),
});

/** A role set as the database stores it: unique, canonical order, SUPER_ADMIN always in it (lock L4). */
export const canonical = (roles: Iterable<Role>): Role[] => {
  const set = new Set<Role>(roles);
  set.add('SUPER_ADMIN');
  return CANON_ROLES.filter((r) => set.has(r));
};

export const sameRoles = (a: readonly Role[], b: readonly Role[]): boolean =>
  a.length === b.length && a.every((r, i) => r === b[i]);
