import { ApiError, FLAG_ACTION_BY_KEY, isDedicatedFlag } from '@prometheus/contracts';
import { z } from 'zod';
import type { EconomicsReadPort } from '../app/ops-ports.js';
import { AUDIT_LOG_BY_ROLE, TELEMETRY_BY_ROLE, projectBreakers, projectTelemetry } from '../domain/scopes.js';
import type { AdminRouteId } from '../domain/permissions.js';
import type { AdminRouteHandler } from './admin-route-table.js';

export interface EconomicsHandlerDeps {
  readonly economics: EconomicsReadPort;
}

type EconomicsId = 'BREAKERS_LIST' | 'FLAGS_LIST' | 'TELEMETRY_AI' | 'PAYOUTS_LIST' | 'AUDIT_LOG_LIST';

/** The telemetry window: the spec's economics are 7-day figures. */
export const AI_TELEMETRY_WINDOW_DAYS = 7;
export const PAYOUTS_PAGE = 100;
export const AUDIT_LOG_MAX_PAGE = 200;

const AuditLogQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(AUDIT_LOG_MAX_PAGE).default(50),
  before_id: z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  // C-13 search: exact action / target-type codes, one admin id, a time window; no free text
  action: z
    .string()
    .regex(/^[A-Z][A-Z0-9_]{2,63}$/)
    .optional(),
  target_type: z
    .string()
    .regex(/^[A-Z][A-Z0-9_]{2,63}$/)
    .optional(),
  admin_user_id: z.uuid().optional(),
  from: z.iso.datetime().optional(),
  to: z.iso.datetime().optional(),
});

/** M2/M6 reads (ENG-T6 section 6): `GET /breakers`, `/telemetry/ai`, `/payouts`, `/audit-log`. Role gates are the table's rows; a handler never checks a role. */
export function economicsHandlers(d: EconomicsHandlerDeps): Record<EconomicsId, AdminRouteHandler> {
  return {
    BREAKERS_LIST: {
      kind: 'READ',
      query: async (tx, ctx) => ({
        result: projectBreakers(TELEMETRY_BY_ROLE[ctx.principal.role], await d.economics.breakers(tx.scope)),
      }),
    },
    FLAGS_LIST: {
      kind: 'READ',
      query: async (tx, ctx) => {
        const scope = TELEMETRY_BY_ROLE[ctx.principal.role];
        // the same scoping as the breaker board: the cost and flag picture is FULL's; a Wiki editor sees the one flag that is theirs (the crawler pause), Student Support none
        const visible = (await d.economics.flags(tx.scope)).filter(
          (f) => scope === 'FULL' || (scope === 'WIKI_METRICS' && f.flagKey === 'crawler.paused'),
        );
        return {
          result: {
            flags: visible.map((f) => ({
              flag_key: f.flagKey,
              enabled: f.enabled,
              source: f.source,
              reason: f.reason,
              updated_at: f.updatedAt,
              // the step-up action a PATCH of this flag needs: the dedicated flag has its own, every other is FLAG_SET
              step_up_action: isDedicatedFlag(f.flagKey) ? FLAG_ACTION_BY_KEY[f.flagKey] : 'FLAG_SET',
            })),
          },
        };
      },
    },
    TELEMETRY_AI: {
      kind: 'READ',
      query: async (tx, ctx) => ({
        result: projectTelemetry(
          TELEMETRY_BY_ROLE[ctx.principal.role],
          AI_TELEMETRY_WINDOW_DAYS,
          await d.economics.aiTelemetry(tx.scope, AI_TELEMETRY_WINDOW_DAYS),
        ),
      }),
    },
    PAYOUTS_LIST: {
      kind: 'READ',
      query: async (tx) => ({
        result: {
          payouts: (await d.economics.payouts(tx.scope, PAYOUTS_PAGE)).map((p) => ({
            id: p.id,
            referee_order_id: p.refereeOrderId,
            beneficiary_kind: p.beneficiaryKind,
            beneficiary_ref: p.beneficiaryRef,
            amount_eur_cents: p.amountEurCents,
            status: p.status,
            created_at: p.createdAt,
          })),
        },
      }),
    },
    AUDIT_LOG_LIST: {
      kind: 'READ',
      query: async (tx, ctx) => {
        const parsed = AuditLogQuery.safeParse(ctx.query);
        if (!parsed.success) throw new ApiError('VALIDATION_FAILED');
        const rows = await d.economics.auditLog(
          tx.scope,
          parsed.data.limit,
          parsed.data.before_id,
          AUDIT_LOG_BY_ROLE[ctx.principal.role],
          {
            action: parsed.data.action,
            targetType: parsed.data.target_type,
            adminUserId: parsed.data.admin_user_id,
            from: parsed.data.from === undefined ? undefined : new Date(parsed.data.from),
            to: parsed.data.to === undefined ? undefined : new Date(parsed.data.to),
          },
        );
        return {
          result: {
            entries: rows.map((r) => ({
              id: r.id,
              event_uuid: r.eventUuid,
              admin_user_id: r.adminUserId,
              admin_role: r.adminRole,
              action: r.action,
              target_type: r.targetType,
              target_id: r.targetId,
              before: r.before,
              after: r.after,
              reason: r.reason,
              created_at: r.createdAt,
            })),
            next_before_id: rows.length === parsed.data.limit ? (rows[rows.length - 1]?.id ?? null) : null,
          },
        };
      },
    },
  } satisfies Record<EconomicsId, AdminRouteHandler> & Partial<Record<AdminRouteId, AdminRouteHandler>>;
}
