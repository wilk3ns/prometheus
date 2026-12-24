import { apiPath } from '@prometheus/api-client';
import { queryOptions } from '@tanstack/preact-query';
import { api } from '../../api';

/**
 * The M6 ledger reads as the ops-api serves them (apps/core/src/modules/admin `http/routes-directory.ts` PROMOS_LIST /
 * SETTLEMENT_OBLIGATIONS_LIST, `http/routes-economics.ts` PAYOUTS_LIST, `app/growth-services.ts` channel spend), and the bundle copies of the
 * contract rules their forms check before anything is frozen (`@prometheus/contracts` admin-money-actions / admin-actions / admin-growth-actions;
 * `test/mc3.test.tsx` pins every copy equal to the contract).
 */
export interface PromoRow {
  readonly code: string;
  readonly kind: string;
  readonly beneficiary_ref: string | null;
  readonly partner_bounty_cents: number | null;
  readonly discount_eur_cents: number;
  readonly active: boolean;
  readonly created_at: string;
  readonly paid_uses: number;
}

export interface ObligationRow {
  readonly id: string;
  readonly kind: string;
  readonly status: string;
  readonly order_id: string | null;
  readonly amount_eur_cents: number | null;
  readonly reason_code: string;
  readonly attempts: number;
  readonly ops_resolution: string | null;
  readonly dispute_status: string | null;
  readonly last_error: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface PayoutRow {
  readonly id: string;
  readonly referee_order_id: string;
  readonly beneficiary_kind: string;
  readonly beneficiary_ref: string | null;
  readonly amount_eur_cents: number;
  readonly status: string;
  readonly created_at: string;
}

export interface SpendRow {
  readonly day: string;
  readonly channel: string;
  readonly utm_source: string;
  readonly spend_usd_micros: number;
  readonly entered_by_admin_id: string;
  readonly created_at: string;
}

export type SettlementScope = 'NEEDS_HUMAN' | 'ALL';

export const promosQuery = queryOptions({
  queryKey: ['m6', 'promos'] as const,
  queryFn: ({ signal }) =>
    api.get<{ readonly promos: readonly PromoRow[] }>(apiPath`/api/v1/admin/promos?limit=${200}`, { signal }),
});

export const obligationsQuery = (scope: SettlementScope) =>
  queryOptions({
    queryKey: ['m6', 'settlement', scope] as const,
    queryFn: ({ signal }) =>
      api.get<{ readonly scope: SettlementScope; readonly obligations: readonly ObligationRow[] }>(
        apiPath`/api/v1/admin/settlement-obligations?scope=${scope}&limit=${200}`,
        { signal },
      ),
  });

export const payoutsQuery = queryOptions({
  queryKey: ['m6', 'payouts'] as const,
  queryFn: ({ signal }) =>
    api.get<{ readonly payouts: readonly PayoutRow[] }>(apiPath`/api/v1/admin/payouts`, { signal }),
});

export const spendQuery = queryOptions({
  queryKey: ['m6', 'spend'] as const,
  queryFn: ({ signal }) =>
    api.get<{ readonly entries: readonly SpendRow[]; readonly window_days: number }>(
      apiPath`/api/v1/admin/economics/channel-spend`,
      { signal },
    ),
});

// ---- contract copies -------------------------------------------------------------------------------------------------------------------
export const PROMO_KINDS = ['IELTS_PARTNER', 'AMBASSADOR'] as const;
export const PROMO_CODE_SHAPE = /^(?!PRM-)[A-Z0-9][A-Z0-9-]{2,30}[A-Z0-9]$/;
export const PROMO_BENEFICIARY_SHAPE = /^[a-z0-9][a-z0-9._-]{2,63}$/;
export const PROMO_BOUNTY_MAX_CENTS = 3500;

export const MAIL_TEMPLATES = ['manual', 'failed-refund'] as const;
export const SETTLEMENT_ACTIONS = ['CLAIM', 'ABORT_CLAIM', 'SETTLE'] as const;
export const SETTLEMENT_RESOLUTIONS = [
  'PAID_MANUALLY',
  'SETTLED_VIA_CHARGEBACK',
  'DISPUTE_WON_REFUND_ISSUED',
  'UNKNOWN_ORDER_REFUNDED',
  'UNKNOWN_ORDER_RETAINED',
] as const;
export const SETTLEMENT_NOTE_CODES = [
  'CLAIM_FOR_WIRE_EXECUTION',
  'CLAIM_RELEASED_BY_OPERATOR',
  'BANK_TRANSFER_CONFIRMED_BY_FINANCE',
  'STRIPE_REFUND_CONFIRMED_ON_DASHBOARD',
  'CHARGEBACK_LOSS_ACCEPTED',
  'DUPLICATE_OR_TEST_UNKNOWN_ORDER',
] as const;
/** An open obligation no operator has claimed: only the server knows whether it is waiting after a failure (`NOT_IN_BACKOFF`). */
export const canRetryNow = (o: ObligationRow): boolean =>
  (o.status === 'PENDING' || o.status === 'VENDOR_PENDING') && o.ops_resolution === null;

export const TICKET_REF_SHAPE = /^OPS-[0-9]{1,8}$/;

export const CHANNEL_SHAPE = /^[a-z][a-z0-9_]*$/;
export const UTM_SHAPE = /^[a-z0-9_.-]+$/;
