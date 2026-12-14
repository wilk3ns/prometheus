import { apiPath } from '@prometheus/api-client';
import { queryOptions } from '@tanstack/preact-query';
import { api } from '../../api';

/**
 * Module 2 reads as the ops-api serves them (apps/core/src/modules/admin `http/routes-economics.ts`, `domain/scopes.ts`). What a role sees is
 * the SERVER's projection (`TELEMETRY_BY_ROLE`): FULL roles read calls, cost and outcomes; WIKI_EDITOR the Wiki subsystems and CB-04
 * without money; STUDENT_SUPPORT a status word per subsystem and breaker. Every field below is optional where a projection omits it.
 */
export type TelemetryScope = 'FULL' | 'WIKI_METRICS' | 'STATUS_ONLY';
export type PublicStatus = 'GREEN' | 'DEGRADED' | 'DOWN';

export interface SubsystemRow {
  readonly subsystem: string;
  readonly calls?: number;
  readonly cost_usd?: number;
  readonly outcomes?: Readonly<Record<string, number>>;
  readonly status?: PublicStatus;
}

export interface TelemetryAnswer {
  readonly window_days: number;
  readonly subsystems: readonly SubsystemRow[];
  readonly daily_cost_usd?: readonly { readonly day: string; readonly cost_usd: number }[];
}

export interface BreakerBoardRow {
  readonly breaker_id: string;
  readonly state?: 'GREEN' | 'YELLOW' | 'RED';
  readonly status?: PublicStatus;
  readonly metrics?: Readonly<Record<string, unknown>>;
  readonly last_evaluated_at?: string | null;
  readonly tripped_at?: string | null;
  readonly cleared_at?: string | null;
}

export interface FlagRow {
  readonly flag_key: string;
  readonly enabled: boolean;
  readonly source: string;
  readonly reason: string | null;
  readonly updated_at: string;
  /** The step-up action a change of THIS flag needs (the server names it: one action per flag). */
  readonly step_up_action: 'FLAG_SET' | 'CRAWLER_PAUSE_SET';
}

export const telemetryQuery = queryOptions({
  queryKey: ['telemetry', 'ai'] as const,
  queryFn: ({ signal }) => api.get<TelemetryAnswer>(apiPath`/api/v1/admin/telemetry/ai`, { signal }),
});

export const breakerBoardQuery = queryOptions({
  queryKey: ['breakers'] as const,
  queryFn: ({ signal }) =>
    api.get<{ readonly breakers: readonly BreakerBoardRow[] }>(apiPath`/api/v1/admin/breakers`, { signal }),
});

export const flagsQuery = queryOptions({
  queryKey: ['flags'] as const,
  queryFn: ({ signal }) =>
    api.get<{ readonly flags: readonly FlagRow[] }>(apiPath`/api/v1/admin/flags`, { signal }),
});

/** Which projection the server answered with, read from the answer itself (never assumed from the role). */
export function scopeOf(t: TelemetryAnswer): TelemetryScope {
  if (t.daily_cost_usd !== undefined || t.subsystems.some((s) => s.cost_usd !== undefined)) return 'FULL';
  if (t.subsystems.some((s) => s.status !== undefined)) return 'STATUS_ONLY';
  return 'WIKI_METRICS';
}

/** The breaker's word and pill tone, whichever projection carried it. */
export function breakerTone(b: BreakerBoardRow): {
  readonly word: string;
  readonly tone: 'emerald' | 'amber' | 'crimson';
} {
  const s = b.state ?? b.status;
  if (s === 'GREEN') return { word: 'GREEN', tone: 'emerald' };
  if (s === 'YELLOW' || s === 'DEGRADED') return { word: s, tone: 'amber' };
  return { word: s ?? 'UNKNOWN', tone: 'crimson' };
}

/** A breaker is cleared only when it is not GREEN (clearing a GREEN breaker is a no-op the server audits as a replay). */
export const canClear = (b: BreakerBoardRow, caps: ReadonlySet<string>): boolean =>
  caps.has('BREAKER_CLEAR') && b.state !== undefined && b.state !== 'GREEN';

/** A flag can be changed by a role that holds the flag's OWN step-up action. */
export const canSetFlag = (f: FlagRow, caps: ReadonlySet<string>): boolean => caps.has(f.step_up_action);

/** The breakers' names (docs/08 Module 2, `CB-01`–`CB-06`). */
export const BREAKER_NAMES: Readonly<Record<string, string>> = {
  'CB-01': 'Voice Burn Ceiling',
  'CB-02': 'AZ Card Decline Watchdog',
  'CB-03': 'Paid Channel CAC Ceiling',
  'CB-04': 'Deep Wiki Refund/Swap Guard',
  'CB-05': 'Country VAT Threshold Meter',
  'CB-06': 'Stripe Dispute Guard',
};

/** The staff reason rule of the flag and breaker payloads (`StaffReason`: 3..500 characters, no control characters). */
export function staffReasonError(text: string): string | null {
  const t = text.trim();
  if (t.length < 3) return 'Please enter at least 3 characters of reason.';
  for (const ch of t) {
    const p = ch.codePointAt(0) ?? 0;
    if (p < 0x20 || p === 0x7f) return 'The reason cannot hold control characters (line breaks included).';
  }
  return null;
}
