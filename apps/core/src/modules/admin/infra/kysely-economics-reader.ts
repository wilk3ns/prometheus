import { sql } from 'kysely';
import { toKysely, type TxScope } from '@prometheus/db';
import type {
  AiTelemetry,
  AuditLogFilter,
  AuditLogRow,
  BreakerFlagRow,
  BreakerRow,
  EconomicsReadPort,
  FeatureFlagRow,
  PayoutRow,
} from '../app/ops-ports.js';

const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());
const STATES = ['GREEN', 'YELLOW', 'RED'] as const;

/** The M2/M6 reads on the `ops_api_server` pool (SELECT inherited from `app_core` on the breaker, ledger and payout tables; SELECT on the audit log for `ops_api`). */
export class KyselyEconomicsReader implements EconomicsReadPort {
  async breakers(
    tx: TxScope,
  ): Promise<{ breakers: readonly BreakerRow[]; flags: readonly BreakerFlagRow[] }> {
    const db = toKysely(tx);
    const rows = (
      await sql<{
        breaker_id: string;
        state: string;
        metrics_json: Record<string, unknown>;
        last_evaluated_at: Date | null;
        tripped_at: Date | null;
        cleared_at: Date | null;
      }>`SELECT breaker_id, state, metrics_json, last_evaluated_at, tripped_at, cleared_at FROM econ.breaker_state ORDER BY breaker_id`.execute(
        db,
      )
    ).rows;
    const flags = (
      await sql<{ flag_key: string; enabled: boolean; source: string }>`
        SELECT flag_key, enabled, source FROM ops.system_feature_flag
         WHERE flag_key = ANY (ARRAY['cold_utm_chat_first', 'retarget_only_30pct', 'scale_pause', 'seed_breaker_thresholds',
                                     'market_block_az', 'market_block_ua', 'market_block_kz', 'market_block_ge', 'market_block_uz'])
         ORDER BY flag_key`.execute(db)
    ).rows;
    return {
      breakers: rows.map((r) => ({
        breakerId: r.breaker_id,
        state: STATES.find((s) => s === r.state) ?? 'RED',
        metrics: r.metrics_json,
        lastEvaluatedAt: iso(r.last_evaluated_at),
        trippedAt: iso(r.tripped_at),
        clearedAt: iso(r.cleared_at),
      })),
      flags: flags.map((f) => ({ flagKey: f.flag_key, enabled: f.enabled, source: f.source })),
    };
  }

  async flags(tx: TxScope): Promise<readonly FeatureFlagRow[]> {
    const rows = (
      await sql<{
        flag_key: string;
        enabled: boolean;
        source: string;
        reason: string | null;
        updated_at: Date;
      }>`SELECT flag_key, enabled, source, reason, updated_at FROM ops.system_feature_flag ORDER BY flag_key`.execute(
        toKysely(tx),
      )
    ).rows;
    return rows.map((r) => ({
      flagKey: r.flag_key,
      enabled: r.enabled,
      source: r.source,
      reason: r.reason,
      updatedAt: r.updated_at.toISOString(),
    }));
  }

  async aiTelemetry(tx: TxScope, windowDays: number): Promise<AiTelemetry> {
    const db = toKysely(tx);
    const bySubsystem = (
      await sql<{ subsystem: string; outcome: string; calls: number; cost: number }>`
        SELECT subsystem, outcome, count(*)::int AS calls, coalesce(sum(estimated_cost_usd), 0)::float8 AS cost
          FROM econ.ai_usage_ledger
         WHERE created_at >= now() - make_interval(days => ${windowDays}::int)
         GROUP BY subsystem, outcome ORDER BY subsystem, outcome`.execute(db)
    ).rows;
    const daily = (
      await sql<{ day: string; cost: number }>`
        SELECT to_char((created_at AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS day, coalesce(sum(estimated_cost_usd), 0)::float8 AS cost
          FROM econ.ai_usage_ledger
         WHERE created_at >= now() - make_interval(days => ${windowDays}::int)
         GROUP BY 1 ORDER BY 1`.execute(db)
    ).rows;
    const subsystems = new Map<
      string,
      { calls: number; costUsd: number; outcomes: Record<string, number> }
    >();
    for (const r of bySubsystem) {
      const s = subsystems.get(r.subsystem) ?? { calls: 0, costUsd: 0, outcomes: {} };
      s.calls += Number(r.calls);
      s.costUsd += Number(r.cost);
      s.outcomes[r.outcome] = Number(r.calls);
      subsystems.set(r.subsystem, s);
    }
    return {
      subsystems: [...subsystems.entries()].map(([subsystem, s]) => ({ subsystem, ...s })),
      dailyCostUsd: daily.map((d) => ({ day: d.day, costUsd: Number(d.cost) })),
    };
  }

  async payouts(tx: TxScope, limit: number): Promise<readonly PayoutRow[]> {
    const { rows } = await sql<{
      id: string;
      referee_order_id: string;
      beneficiary_kind: string;
      beneficiary_ref: string;
      amount_eur_cents: string;
      status: string;
      created_at: Date;
    }>`SELECT id, referee_order_id, beneficiary_kind, beneficiary_ref, amount_eur_cents::text, status, created_at
         FROM commerce.cac_payout ORDER BY created_at DESC, id LIMIT ${limit}`.execute(toKysely(tx));
    return rows.map((r) => ({
      id: r.id,
      refereeOrderId: r.referee_order_id,
      beneficiaryKind: r.beneficiary_kind,
      beneficiaryRef: r.beneficiary_ref,
      amountEurCents: Number(r.amount_eur_cents),
      status: r.status,
      createdAt: r.created_at.toISOString(),
    }));
  }

  async auditLog(
    tx: TxScope,
    limit: number,
    beforeId: number | undefined,
    actions: 'ALL' | readonly string[],
    filter: AuditLogFilter = {},
  ): Promise<readonly AuditLogRow[]> {
    const action = filter.action ?? null;
    const targetType = filter.targetType ?? null;
    const adminUserId = filter.adminUserId ?? null;
    const from = filter.from ?? null;
    const to = filter.to ?? null;
    const { rows } = await sql<{
      id: string;
      event_uuid: string;
      admin_user_id: string | null;
      admin_role: string;
      action: string;
      target_type: string;
      target_id: string;
      before_json: unknown;
      after_json: unknown;
      reason: string;
      created_at: Date;
    }>`SELECT id::text, event_uuid, admin_user_id, admin_role, action, target_type, target_id, before_json, after_json, reason, created_at
         FROM ops.admin_audit_log
        WHERE ${beforeId === undefined ? sql`true` : sql`id < ${beforeId}`}
          AND ${actions === 'ALL' ? sql`true` : sql`action = ANY (${[...actions]}::text[])`}
          AND (${action}::text IS NULL OR action = ${action}::text)
          AND (${targetType}::text IS NULL OR target_type = ${targetType}::text)
          AND (${adminUserId}::uuid IS NULL OR admin_user_id = ${adminUserId}::uuid)
          AND (${from}::timestamptz IS NULL OR created_at >= ${from}::timestamptz)
          AND (${to}::timestamptz IS NULL OR created_at < ${to}::timestamptz)
        ORDER BY ops.admin_audit_log.id DESC LIMIT ${limit}`.execute(toKysely(tx));
    return rows.map((r) => ({
      id: Number(r.id),
      eventUuid: r.event_uuid,
      adminUserId: r.admin_user_id,
      adminRole: r.admin_role,
      action: r.action,
      targetType: r.target_type,
      targetId: r.target_id,
      before: r.before_json,
      after: r.after_json,
      reason: r.reason,
      createdAt: r.created_at.toISOString(),
    }));
  }
}
