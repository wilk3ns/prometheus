import {
  AdminLoginVerifyRequest,
  ApiError,
  StepUpEnvelope,
  StepUpOptionsRequest,
} from '@prometheus/contracts';
import { readBody } from '../../../http/body.js';
import type { AppContext } from '../../../http/context.js';
import { type AdminActionRunner, type StepUpInput } from '../app/action-runner.js';
import type { AdminAuthService } from '../app/auth-service.js';
import type { AdminPrincipal } from '../app/ports.js';
import type { TakeoverService } from '../app/takeover-service.js';
import { ADMIN_ROUTES, type AdminRouteDef, type AdminRouteId } from '../domain/permissions.js';
import type { AdminHandler } from './admin-route-table.js';

export interface AdminHandlerDeps {
  readonly auth: AdminAuthService;
  readonly actions: AdminActionRunner;
  readonly takeover: TakeoverService;
}

const defOf = (id: AdminRouteId): AdminRouteDef => {
  const def = ADMIN_ROUTES.find((r) => r.id === id);
  if (def === undefined) throw new Error(`no such admin route: ${id}`);
  return def;
};

const principalOf = (admin: AdminPrincipal | undefined): AdminPrincipal => {
  if (admin === undefined) throw new ApiError('UNAUTHENTICATED');
  return admin;
};

const ipOf = (c: AppContext): string | undefined => c.get('clientIp');

/** The step-up envelope of a mutation: the action's own input and the assertion that signed its hash. */
async function stepUpOf(c: AppContext): Promise<StepUpInput> {
  const body = await readBody(c, StepUpEnvelope);
  return { payload: body.payload, assertion: body.assertion };
}

/**
 * One handler per row of `ADMIN_ROUTES`, keyed by the row's id (the table registration refuses a missing or an extra one). A handler never checks
 * a role: the table did. A mutation never opens its own transaction: it runs through `AdminActionRunner` (step-up, action and audit in one).
 */
export function adminHandlers(d: AdminHandlerDeps): Record<AdminRouteId, AdminHandler> {
  return {
    AUTH_LOGIN_OPTIONS: async (c) => c.json(await d.auth.loginOptions(ipOf(c))),
    AUTH_LOGIN_VERIFY: async (c) => {
      const body = await readBody(c, AdminLoginVerifyRequest);
      const session = await d.auth.loginVerify(body.assertion, ipOf(c));
      return c.json({
        access_token: session.token,
        token_type: 'Bearer',
        expires_at: session.expiresAt.toISOString(),
        role: session.role,
      });
    },
    AUTH_LOGOUT: async (c, admin) => {
      await d.auth.logout(principalOf(admin), ipOf(c));
      return c.body(null, 204);
    },
    ME: (c, admin) => {
      const a = principalOf(admin);
      return c.json({ admin_id: a.adminId, role: a.role, amr: ['webauthn'] });
    },
    STEP_UP_OPTIONS: async (c, admin) =>
      c.json(await d.auth.stepUpOptions(principalOf(admin), await readBody(c, StepUpOptionsRequest))),
    APPLICANT_TAKEOVER: async (c, admin) => {
      const principal = principalOf(admin);
      const stepUp = await stepUpOf(c);
      const result = await d.actions.run(
        principal,
        defOf('APPLICANT_TAKEOVER'),
        { ip: ipOf(c), pathParams: c.req.param() },
        stepUp,
        (tx) => d.takeover.apply(tx, principal, stepUp.payload),
      );
      return c.json(result);
    },
  };
}
