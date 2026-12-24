import { AdminLoginVerifyRequest, ApiError, StepUpOptionsRequest } from '@prometheus/contracts';
import { readBody } from '../../../http/body.js';
import type { AdminAuthService } from '../app/auth-service.js';
import type { RefundApprovalPort } from '../app/ports.js';
import type { TakeoverService } from '../app/takeover-service.js';
import { auditState } from '../domain/audit.js';
import type { AdminRouteId } from '../domain/permissions.js';
import type { AdminRouteHandler } from './admin-route-table.js';
import { proofOf, stepUpHandler } from './handler-kit.js';
import { clearOpsSessionCookie, setOpsSessionCookie } from './session-cookie.js';
import { controlHandlers, type ControlHandlerDeps } from './routes-control.js';
import { directoryHandlers, type DirectoryHandlerDeps } from './routes-directory.js';
import { economicsHandlers, type EconomicsHandlerDeps } from './routes-economics.js';
import { growthHandlers, type GrowthHandlerDeps } from './routes-growth.js';
import { inboxHandlers, type InboxHandlerDeps } from './routes-inbox.js';
import { intelligenceHandlers, type IntelligenceHandlerDeps } from './routes-intelligence.js';
import { moneyHandlers, type MoneyHandlerDeps } from './routes-money.js';
import { pricingHandlers, type PricingHandlerDeps } from './routes-pricing.js';
import { campaignHandlers, type CampaignHandlerDeps } from './routes-campaigns.js';
import { resolutionHandlers, type ResolutionHandlerDeps } from './routes-resolution.js';
import { studioHandlers, type StudioHandlerDeps } from './routes-studio.js';

export interface AdminHandlerDeps
  extends
    ControlHandlerDeps,
    DirectoryHandlerDeps,
    EconomicsHandlerDeps,
    GrowthHandlerDeps,
    InboxHandlerDeps,
    IntelligenceHandlerDeps,
    MoneyHandlerDeps,
    PricingHandlerDeps,
    CampaignHandlerDeps,
    ResolutionHandlerDeps,
    StudioHandlerDeps {
  readonly auth: AdminAuthService;
  readonly takeover: TakeoverService;
  readonly refunds: RefundApprovalPort;
}

type DenyAllId = 'EXPORT_RAW';

/**
 * One handler per row of `ADMIN_ROUTES` (except the DENY_ALL rows), keyed by the row's id; the registration refuses a missing, an extra or a
 * wrong-kind one. A handler never checks a role (the table did), never opens a transaction and never calls the step-up runner (the registration
 * wraps a MUTATION in `AdminActionRunner.run`).
 */
export function adminHandlers(
  d: AdminHandlerDeps,
): Record<Exclude<AdminRouteId, DenyAllId>, AdminRouteHandler> {
  return {
    ...controlHandlers(d),
    ...directoryHandlers(d),
    ...economicsHandlers(d),
    ...growthHandlers(d),
    ...inboxHandlers(d),
    ...intelligenceHandlers(d),
    ...moneyHandlers(d),
    ...pricingHandlers(d),
    ...campaignHandlers(d),
    ...resolutionHandlers(d),
    ...studioHandlers(d),
    AUTH_LOGIN_OPTIONS: {
      kind: 'CEREMONY',
      handle: async (c) => c.json(await d.auth.loginOptions(c.get('clientIp'))),
    },
    AUTH_LOGIN_VERIFY: {
      kind: 'CEREMONY',
      handle: async (c) => {
        const body = await readBody(c, AdminLoginVerifyRequest);
        const session = await d.auth.loginVerify(body.assertion, c.get('clientIp'));
        // ADR-S-T7-08: the session token travels in the cookie only; the body says when it ends and which role signed in
        setOpsSessionCookie(c, session.token, session.expiresAt);
        return c.json({ expires_at: session.expiresAt.toISOString(), role: session.role });
      },
    },
    AUTH_LOGOUT: {
      kind: 'CEREMONY',
      handle: async (c, admin) => {
        if (admin === undefined) throw new ApiError('UNAUTHENTICATED');
        await d.auth.logout(admin, c.get('clientIp'));
        clearOpsSessionCookie(c);
        return c.body(null, 204);
      },
    },
    STEP_UP_OPTIONS: {
      kind: 'CEREMONY',
      handle: async (c, admin) => {
        if (admin === undefined) throw new ApiError('UNAUTHENTICATED');
        return c.json(await d.auth.stepUpOptions(admin, await readBody(c, StepUpOptionsRequest)));
      },
    },
    ME: {
      kind: 'READ',
      query: (_tx, ctx) =>
        Promise.resolve({
          result: {
            admin_id: ctx.principal.adminId,
            role: ctx.principal.role,
            amr: ['webauthn'],
            capabilities: [...ctx.principal.capabilities].sort(),
          },
        }),
    },
    APPLICANT_HUMAN_TAKEOVER: stepUpHandler('HUMAN_TAKEOVER', (tx, input, ctx) =>
      d.takeover.apply(tx, ctx.principal, proofOf(ctx), input),
    ),
    REFUND_REQUESTS_LIST: {
      kind: 'READ',
      query: async (tx) => {
        const pending = await d.refunds.listPending(tx.scope);
        return {
          result: {
            requests: pending.map((r) => ({
              id: r.id,
              category: r.category,
              group_key: r.groupKey,
              amount_eur_cents: r.amountCents === null ? null : Number(r.amountCents),
              age_seconds: r.ageSeconds,
              legs: r.legs,
            })),
          },
        };
      },
    },
    REFUND_REQUEST_APPROVE: stepUpHandler('REFUND_APPROVE', async (tx, input, ctx) => {
      if (ctx.stepUp === undefined) throw new ApiError('STEP_UP_REQUIRED');
      const out = await d.refunds.approve(tx.scope, {
        requestId: input.request_id,
        adminId: ctx.principal.adminId,
        challengeSha256: ctx.stepUp.challengeSha256,
      });
      if (out.kind === 'NOT_FOUND') throw new ApiError('NOT_FOUND');
      // the SQL function is the authority on who may approve what: its refusal is a 403 and rolls the consumed challenge back with it
      if (out.kind === 'REFUSED') throw new ApiError('FORBIDDEN', out.code);
      return {
        result: { request_id: input.request_id, newly_approved: out.newlyApproved.length, legs: out.legs },
        audit: {
          // a replay or a concurrent loser made no approval: its row says so, so the log never claims an approval twice
          action: out.approvedHere ? 'REFUND_APPROVE' : 'REFUND_APPROVE_REPLAY',
          targetType: 'REFUND_APPROVAL_REQUEST',
          targetId: input.request_id,
          before: auditState({ request_status: 'PENDING_APPROVAL', category_kind: out.category }),
          after: auditState({
            request_status: 'APPROVED',
            category_kind: out.category,
            leg_count: out.legs,
            released_count: out.newlyApproved.length,
            ...(out.amountCents === null ? {} : { amount_cents: Number(out.amountCents) }),
          }),
          reason: 'refund approved by step-up',
        },
      };
    }),
  };
}
