import type { AdminRole } from '@prometheus/contracts';

/**
 * What each role sees of the audit log, the AI telemetry and the breaker board (docs/08 section 2 RBAC table: "Immutable Audit Log: Finance = Financial Audit Only; Ops = Read-Only",
 * "AI Telemetry: Wiki Editor = Wiki Metrics Only, Student Support = Read-Only Status, Finance = Full Cost and Margin"; architect RBAC-MATRIX 2c `AUDIT_LOG_BY_ROLE` and
 * `TELEMETRY_BY_ROLE`). The founder decides WHO may call a route (`ops.role_permission`); this module decides WHAT the caller gets, so a widened capability never widens a disclosure.
 * Pure, and every map is total over the five roles: a role added to `ADMIN_ROLES` does not compile until it has an entry, and the least-privileged reading of a role the founder
 * may grant the capability to is stated, never defaulted.
 */

/** The audit actions a FINANCE_ANALYST reads: the money actions only. Break-glass reasons, applicant views, takeovers and RBAC changes are not among them. */
export const FINANCE_AUDIT_ACTIONS = [
  'REFUND_APPROVE',
  'MANUAL_REFUND_REQUEST',
  'SETTLEMENT_CLAIM',
  'SETTLEMENT_SETTLE',
  'SETTLEMENT_ABORT_CLAIM',
  'SETTLEMENT_RETRY_NOW',
  'PROMO_MINT',
  'OPS_MAIL_RESEND',
  'CHANNEL_SPEND_SET',
] as const;

export type AuditScope = 'ALL' | readonly string[];

/** `'ALL'` is SUPER_ADMIN and OPS_MANAGER ("Read-Only" for Ops); a Wiki editor or Student Support who is granted the capability reads no action at all. */
export const AUDIT_LOG_BY_ROLE: Readonly<Record<AdminRole, AuditScope>> = {
  SUPER_ADMIN: 'ALL',
  OPS_MANAGER: 'ALL',
  FINANCE_ANALYST: FINANCE_AUDIT_ACTIONS,
  WIKI_EDITOR: [],
  STUDENT_SUPPORT: [],
};

/**
 * FULL           cost, margin, metrics and flags (SUPER_ADMIN, OPS_MANAGER, FINANCE_ANALYST "Full Cost and Margin")
 * WIKI_METRICS   the Wiki subsystems' calls and outcomes and the Wiki breaker (CB-04): no USD, no flag, no other breaker
 * STATUS_ONLY    "Read-Only Status": GREEN / DEGRADED / DOWN per breaker and per subsystem, no cost, no count, no metric
 */
export type TelemetryScope = 'FULL' | 'WIKI_METRICS' | 'STATUS_ONLY';

export const TELEMETRY_BY_ROLE: Readonly<Record<AdminRole, TelemetryScope>> = {
  SUPER_ADMIN: 'FULL',
  OPS_MANAGER: 'FULL',
  FINANCE_ANALYST: 'FULL',
  WIKI_EDITOR: 'WIKI_METRICS',
  STUDENT_SUPPORT: 'STATUS_ONLY',
};

export const WIKI_SUBSYSTEMS: readonly string[] = ['WIKI_BASELINE', 'WIKI_DEEP_VERIFY'];
export const WIKI_BREAKERS: readonly string[] = ['CB-04'];

export type PublicStatus = 'GREEN' | 'DEGRADED' | 'DOWN';

export const publicStatusOfBreaker = (state: 'GREEN' | 'YELLOW' | 'RED'): PublicStatus =>
  state === 'GREEN' ? 'GREEN' : state === 'YELLOW' ? 'DEGRADED' : 'DOWN';

/** [ASSUMPTION: the RBAC row names the three words, not the rule] failed calls over all calls of the window: >= 50% is DOWN, >= 10% DEGRADED. */
const FAILED_OUTCOMES: ReadonlySet<string> = new Set(['ERROR', 'DEADLINE', 'SCHEMA_INVALID', 'BUDGET']);
export function publicStatusOfSubsystem(
  calls: number,
  outcomes: Readonly<Record<string, number>>,
): PublicStatus {
  const failed = Object.entries(outcomes).reduce((n, [k, v]) => (FAILED_OUTCOMES.has(k) ? n + v : n), 0);
  if (calls <= 0) return 'GREEN';
  if (failed * 2 >= calls) return 'DOWN';
  return failed * 10 >= calls ? 'DEGRADED' : 'GREEN';
}

// ---- the response projections (wire shape, snake_case) -----------------------------------------------------------------------------------------------------
export interface BreakerBoardInput {
  readonly breakers: readonly {
    readonly breakerId: string;
    readonly state: 'GREEN' | 'YELLOW' | 'RED';
    readonly metrics: Readonly<Record<string, unknown>>;
    readonly lastEvaluatedAt: string | null;
    readonly trippedAt: string | null;
    readonly clearedAt: string | null;
  }[];
  readonly flags: readonly { readonly flagKey: string; readonly enabled: boolean; readonly source: string }[];
}

export function projectBreakers(scope: TelemetryScope, board: BreakerBoardInput): Record<string, unknown> {
  switch (scope) {
    case 'FULL':
      return {
        breakers: board.breakers.map((b) => ({
          breaker_id: b.breakerId,
          state: b.state,
          metrics: b.metrics,
          last_evaluated_at: b.lastEvaluatedAt,
          tripped_at: b.trippedAt,
          cleared_at: b.clearedAt,
        })),
        flags: board.flags.map((f) => ({ flag_key: f.flagKey, enabled: f.enabled, source: f.source })),
      };
    case 'WIKI_METRICS':
      return {
        breakers: board.breakers
          .filter((b) => WIKI_BREAKERS.includes(b.breakerId))
          .map((b) => ({
            breaker_id: b.breakerId,
            state: b.state,
            metrics: b.metrics,
            last_evaluated_at: b.lastEvaluatedAt,
          })),
        flags: [],
      };
    case 'STATUS_ONLY':
      return {
        breakers: board.breakers.map((b) => ({
          breaker_id: b.breakerId,
          status: publicStatusOfBreaker(b.state),
        })),
        flags: [],
      };
  }
}

export interface TelemetryInput {
  readonly subsystems: readonly {
    readonly subsystem: string;
    readonly calls: number;
    readonly costUsd: number;
    readonly outcomes: Readonly<Record<string, number>>;
  }[];
  readonly dailyCostUsd: readonly { readonly day: string; readonly costUsd: number }[];
}

export function projectTelemetry(
  scope: TelemetryScope,
  windowDays: number,
  t: TelemetryInput,
): Record<string, unknown> {
  switch (scope) {
    case 'FULL':
      return {
        window_days: windowDays,
        subsystems: t.subsystems.map((s) => ({
          subsystem: s.subsystem,
          calls: s.calls,
          cost_usd: s.costUsd,
          outcomes: s.outcomes,
        })),
        daily_cost_usd: t.dailyCostUsd.map((x) => ({ day: x.day, cost_usd: x.costUsd })),
      };
    case 'WIKI_METRICS':
      return {
        window_days: windowDays,
        subsystems: t.subsystems
          .filter((s) => WIKI_SUBSYSTEMS.includes(s.subsystem))
          .map((s) => ({ subsystem: s.subsystem, calls: s.calls, outcomes: s.outcomes })),
      };
    case 'STATUS_ONLY':
      return {
        window_days: windowDays,
        subsystems: t.subsystems.map((s) => ({
          subsystem: s.subsystem,
          status: publicStatusOfSubsystem(s.calls, s.outcomes),
        })),
      };
  }
}
