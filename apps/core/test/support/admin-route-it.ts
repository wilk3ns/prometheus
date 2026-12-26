import { ADMIN_ROLES, type AdminRole } from '@prometheus/contracts';
import { adminSql } from '@prometheus/db/testing';
import type { SoftAuthenticator } from '@prometheus/infra-adapters/testing';
import type { RateLimitPort, VaultBlobReaderPort } from '@prometheus/infra-ports';
import type { MarginAssumptions } from '../../src/modules/commerce/domain/margin.js';
import { ORIGIN, openOpsApiIt, type OpsApiIt, type TestAdmin, type VendorFactsFake } from './ops-api-it.js';

/**
 * A harness for the integration tests of the admin routes (T6 M-C3 P3): one admin per role, logged in once, and `signed` which drives a step-up route the way the browser
 * does: `/step-up/options` for the payload, a software-authenticator assertion over the challenge, then the route with `{ payload, assertion }`. `signed` can SIGN one
 * payload and SEND another (`tamper`): the tampered-payload control of every step-up route.
 */
/** An admin with a live session, as the harness drives it. */
export interface Caller {
  readonly admin: TestAdmin;
  readonly token: string;
}

export interface RouteHarness {
  readonly it$: OpsApiIt;
  admin(role: AdminRole): TestAdmin;
  token(role: AdminRole): string;
  /**
   * Another logged-in admin of `role`: one passkey has ONE signature counter, so concurrent step-ups need one admin each, or an `auth` that always reports 0 (as synced passkeys do) when the
   * rule under test is about one admin.
   */
  another(role: AdminRole, auth?: SoftAuthenticator): Promise<Caller>;
  /** options + assertion + route. `stage: 'options'` means the preflight refused before any challenge existed. */
  signed(
    role: AdminRole | Caller,
    method: 'POST' | 'PUT' | 'PATCH',
    path: string,
    action: string,
    payload: Record<string, unknown>,
    tamper?: Record<string, unknown>,
  ): Promise<{ status: number; body: Record<string, unknown>; stage: 'options' | 'route' }>;
  get(role: AdminRole, path: string): Promise<{ status: number; body: Record<string, unknown> }>;
  post(
    role: AdminRole,
    path: string,
    body: unknown,
  ): Promise<{ status: number; body: Record<string, unknown> }>;
  close(): Promise<void>;
}

export async function openRouteHarness(
  overrides: {
    payments?: VendorFactsFake;
    noVendorKey?: true;
    vaultReader?: VaultBlobReaderPort;
    rateLimit?: RateLimitPort;
    margin?: MarginAssumptions;
    hasCopy?: (key: string) => boolean;
  } = {},
): Promise<RouteHarness> {
  const it$ = await openOpsApiIt(overrides);
  const admins = new Map<AdminRole, TestAdmin>();
  const tokens = new Map<AdminRole, string>();
  for (const role of ADMIN_ROLES) {
    const a = await it$.admin(role);
    admins.set(role, a);
    tokens.set(role, await it$.login(a));
  }
  const admin = (role: AdminRole): TestAdmin => {
    const a = admins.get(role);
    if (a === undefined) throw new Error(role);
    return a;
  };
  const token = (role: AdminRole): string => tokens.get(role) ?? '';
  return {
    it$,
    admin,
    token,
    async another(role, auth) {
      const a = await it$.admin(role, auth);
      return { admin: a, token: await it$.login(a) };
    },
    async signed(who, method, path, action, payload, tamper) {
      const caller: Caller = typeof who === 'string' ? { admin: admin(who), token: token(who) } : who;
      const options = await it$.request('POST', '/api/v1/admin/step-up/options', {
        token: caller.token,
        body: { action_type: action, payload },
      });
      if (options.status !== 200) return { status: options.status, body: options.body, stage: 'options' };
      const assertion = caller.admin.auth.assert(options.body as never, ORIGIN);
      const res = await it$.request(method, path, {
        token: caller.token,
        body: { payload: tamper ?? payload, assertion },
      });
      return { status: res.status, body: res.body, stage: 'route' };
    },
    get: (role, path) => it$.request('GET', path, { token: token(role) }),
    post: (role, path, body) => it$.request('POST', path, { token: token(role), body }),
    close: () => it$.close(),
  };
}

/** The audit row of one action on one target, as one string (every column an admin could leak a person through): the zero-PII assertion greps it. */
export function auditText(action: string, targetId: string): string {
  return adminSql(
    `SELECT coalesce(string_agg(
        coalesce(target_type, '') || '|' || coalesce(target_id, '') || '|' || coalesce(before_json::text, '') || '|' || coalesce(after_json::text, '') || '|' || coalesce(reason, ''), E'\\n'), '')
       FROM ops.admin_audit_log WHERE action = '${action}' AND target_id = '${targetId}'`,
  );
}

export const auditCountOf = (action: string, targetId: string): number =>
  Number(
    adminSql(
      `SELECT count(*) FROM ops.admin_audit_log WHERE action = '${action}' AND target_id = '${targetId}'`,
    ),
  );
