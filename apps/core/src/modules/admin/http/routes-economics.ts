import { ApiError } from '@prometheus/contracts';
import { z } from 'zod';
import type { EconomicsReadPort } from '../app/ops-ports.js';
import type { AdminRouteId } from '../domain/permissions.js';
import type { AdminRouteHandler } from './admin-route-table.js';

export interface EconomicsHandlerDeps {
  readonly economics: EconomicsReadPort;
}

type EconomicsId = 'BREAKERS_LIST' | 'TELEMETRY_AI' | 'PAYOUTS_LIST' | 'AUDIT_LOG_LIST';

/** The telemetry window: the spec's economics are 7-day figures. */
export const AI_TELEMETRY_WINDOW_DAYS = 7;
export const PAYOUTS_PAGE = 100;
export const AUDIT_LOG_MAX_PAGE = 200;

const AuditLogQuery = z.strictObject({
  limit: z.coerce.number().int().min(1).max(AUDIT_LOG_MAX_PAGE).default(50),
  before_id: z.coerce.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
});

/** M2/M6 reads (ENG-T6 section 6): `GET /breakers`, `/telemetry/ai`, `/payouts`, `/audit-log`. Role gates are the table's rows; a handler never checks a role. */
export function economicsHandlers(d: EconomicsHandlerDeps): Record<EconomicsId, AdminRouteHandler> {
  return {
    BREAKERS_LIST: {
      kind: 'READ',
      query: async (tx) => {
        const { breakers, flags } = await d.economics.breakers(tx.scope);
        return {
          result: {
            breakers: breakers.map((b) => ({
              breaker_id: b.breakerId,
              state: b.state,
              metrics: b.metrics,
              last_evaluated_at: b.lastEvaluatedAt,
              tripped_at: b.trippedAt,
              cleared_at: b.clearedAt,
            })),
            flags: flags.map((f) => ({ flag_key: f.flagKey, enabled: f.enabled, source: f.source })),
          },
        };
      },
    },
    TELEMETRY_AI: {
      kind: 'READ',
      query: async (tx) => {
        const t = await d.economics.aiTelemetry(tx.scope, AI_TELEMETRY_WINDOW_DAYS);
        return {
          result: {
            window_days: AI_TELEMETRY_WINDOW_DAYS,
            subsystems: t.subsystems.map((s) => ({
              subsystem: s.subsystem,
              calls: s.calls,
              cost_usd: s.costUsd,
              outcomes: s.outcomes,
            })),
            daily_cost_usd: t.dailyCostUsd.map((x) => ({ day: x.day, cost_usd: x.costUsd })),
          },
        };
      },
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
        const rows = await d.economics.auditLog(tx.scope, parsed.data.limit, parsed.data.before_id);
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
