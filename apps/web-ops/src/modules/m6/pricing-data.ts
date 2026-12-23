import { apiPath } from '@prometheus/api-client';
import { queryOptions } from '@tanstack/preact-query';
import { api } from '../../api';
import { MARGIN_FLOOR_MESSAGE } from '../../ui/problem';

/**
 * The back-office price lists (ADR-S-T7-23) as the ops-api serves them (apps/core/src/modules/admin `http/routes-pricing.ts`,
 * `app/pricing-services.ts`). Every money figure here is the SERVER's: the list's cents, its validation (violations, worst margin vs the
 * floor, delta % per tier, approx AZN). The client converts what the operator types into cents and an ISO instant, nothing else
 * (ADR-S-T7-04: no client money maths).
 */
export type PriceCatalog = 'BETA_PRE_VAT' | 'OPTION_C_VAT_INCLUSIVE';
export type PriceSetStatus = 'PROPOSED' | 'SCHEDULED' | 'WITHDRAWN' | 'REJECTED' | 'CANCELLED';

export interface PriceSet {
  readonly id: string;
  readonly catalog: PriceCatalog;
  readonly t1_eur_cents: number;
  readonly t2_eur_cents: number;
  readonly t3_eur_cents: number;
  readonly effective_from: string;
  readonly status: PriceSetStatus;
  readonly source: 'SEED' | 'BACKOFFICE';
  readonly reason_code: string;
  readonly based_on_id: string | null;
  readonly proposed_by_admin_id: string | null;
  readonly proposed_at: string;
  readonly decided_by_admin_id: string | null;
  readonly decided_at: string | null;
  readonly active: boolean;
}

export interface Catalogs {
  readonly current: readonly PriceSet[];
  readonly scheduled: readonly PriceSet[];
  readonly proposals: readonly PriceSet[];
}

export type Tier = 'T1' | 'T2' | 'T3';
export const TIERS: readonly Tier[] = ['T1', 'T2', 'T3'];

export interface PriceValidation {
  readonly ok: boolean;
  readonly violations: readonly string[];
  readonly worst_margin: {
    readonly bps: number;
    readonly floor_bps: number;
    readonly basket: readonly string[];
    readonly scenario: string;
  } | null;
  readonly delta_pct: Readonly<Record<Tier, number>>;
  readonly approx_azn: Readonly<Record<Tier, number>>;
}

export interface PriceCandidate {
  readonly t1_eur_cents: number;
  readonly t2_eur_cents: number;
  readonly t3_eur_cents: number;
  readonly effective_from: string;
}

/** The only catalogue the back-office edits (ADR-S-T7-23 (a): BETA is frozen). */
export const EDITABLE_CATALOG: PriceCatalog = 'OPTION_C_VAT_INCLUSIVE';

/** Mirrors of `@prometheus/contracts` admin-pricing-actions (`test/mc3.test.tsx` pins them). */
export const PRICE_REASON_CODES = [
  'COST_PASS_THROUGH',
  'MARKET_ADJUSTMENT',
  'PROMOTION_END',
  'FX_ADJUSTMENT',
  'CORRECTION',
] as const;
export type PriceReasonCode = (typeof PRICE_REASON_CODES)[number];

/** What each server violation means, in the back-office's words (price-policy.ts `PriceSetViolation`). */
export const VIOLATION_TEXT: Readonly<Record<string, string>> = {
  TIER_ORDER: 'Tiers must rise: T1 < T2 < T3.',
  NOT_WHOLE_EURO: 'Every tier is a whole euro amount.',
  OUT_OF_BOUNDS: 'Every tier stays between €20 and €200.',
  MAX_STEP_25: 'A tier moves at most 25% against the list in force, per edit.',
  MIN_CART_UNREACHABLE: 'Two applications of the dearest tier must reach the €115 initial-order floor.',
  MARGIN_FLOOR: MARGIN_FLOOR_MESSAGE.body,
  EFFECTIVE_TOO_SOON: 'The start must be in the future.',
  CATALOG_FROZEN: 'Only the Option C list is editable; the Beta list is frozen.',
};

export const catalogsQuery = queryOptions({
  queryKey: ['m6', 'pricing', 'catalogs'] as const,
  queryFn: ({ signal }) => api.get<Catalogs>(apiPath`/api/v1/admin/pricing/catalogs`, { signal }),
});

export const historyQuery = queryOptions({
  queryKey: ['m6', 'pricing', 'history'] as const,
  queryFn: ({ signal }) =>
    api.get<{ readonly entries: readonly PriceSet[] }>(apiPath`/api/v1/admin/pricing/history`, { signal }),
});

export const validateQuery = (c: PriceCandidate) =>
  queryOptions({
    queryKey: ['m6', 'pricing', 'validate', c] as const,
    queryFn: ({ signal }) =>
      api.get<PriceValidation>(
        apiPath`/api/v1/admin/pricing/validate?catalog=${EDITABLE_CATALOG}&t1_eur_cents=${c.t1_eur_cents}&t2_eur_cents=${c.t2_eur_cents}&t3_eur_cents=${c.t3_eur_cents}&effective_from=${c.effective_from}`,
        { signal },
      ),
    staleTime: 30_000,
  });

/**
 * A `datetime-local` value read as UTC (`2026-12-20T09:00`) -> the instant the routes take: ISO-8601 with milliseconds and `Z`
 * (`PriceInstant`). Anything else -> `null`.
 */
export function instantOfUtcInput(value: string): string | null {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})$/.exec(value);
  if (m === null) return null;
  const iso = `${m[1] ?? ''}T${m[2] ?? ''}:${m[3] ?? ''}:00.000Z`;
  return Number.isNaN(Date.parse(iso)) ? null : iso;
}

/** The stored instant in the exact form the step-up payload takes (the SQL recomputes `toISOString` of the row). */
export const signedInstant = (stored: string): string => new Date(stored).toISOString();

/** The margin of the worst basket as the server measured it, in percent with two decimals (display of `bps`). */
export const pctOfBps = (bps: number): string => `${(bps / 100).toFixed(2)}%`;

export const signedPct = (n: number): string => `${n > 0 ? '+' : n < 0 ? '−' : '±'}${String(Math.abs(n))}%`;
