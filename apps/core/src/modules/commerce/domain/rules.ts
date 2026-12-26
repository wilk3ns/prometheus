import {
  checkoutLockOf,
  DEADLINE_BUFFER_MS,
  type OrderStatus,
  type PricingTier,
} from '@prometheus/contracts';

/**
 * Pure commerce rules (ENG-T4 §3.1, §4): cart preconditions, payment-window lengths and the order statuses that still
 * hold a credit reservation. Zero I/O. Nothing here (or anywhere at checkout or settlement) looks at where the payer is
 * (founder directive 2026-12-17: anyone anywhere can pay); the location facts are kept as evidence only.
 */
export const SELLABLE_COUNTRIES: readonly string[] = ['IT', 'DE', 'PL', 'HU', 'TR'];
export const SELLABLE_DEGREES: readonly string[] = ['BACHELOR', 'MASTER'];
export const SELLABLE_DEPTHS: readonly string[] = ['BASELINE', 'DEEP_VERIFIED'];
/** `app_window_close_at` must be more than 72 h away (ENG-T4 §3.1 DEADLINE_BUFFER); defined once in the contracts, where the match list's `checkout_lock` reads it too. */
export { DEADLINE_BUFFER_MS };
export const QUOTE_TTL_MS = 15 * 60_000;
export const STUDENT_PAYMENT_WINDOW_MS = 3_600_000;
export const PARENT_LINK_TTL_MS = 24 * 3_600_000;
/** ENG-T8 A1 S-2: nothing (a regenerated link, the order's window) extends a parent order past this age. */
export const PARENT_ORDER_CAP_MS = 48 * 3_600_000;
/** `processing` PaymentIntents re-arm the window by 15 min; the 8th re-arm raises P1 PAYMENT_STUCK_PROCESSING. */
export const PROCESSING_REARM_MS = 15 * 60_000;
export const PROCESSING_REARM_ALERT = 8;
export const REWARD_VEST_MS = 72 * 3_600_000;
export const DISPUTE_REVIEW_MS = 20 * 3_600_000;
/** PEER_REFERRAL reward: 20.00 EUR, 25.00 EUR when the referee bought 3+ applications (GR-TAX-008 cap 150 / season). */
export const REFERRAL_REWARD_CENTS = 2000n;
export const REFERRAL_REWARD_3PLUS_CENTS = 2500n;
export const PROMO_SEASON_CAP_CENTS = 15000n;

/** ADR-S-T7-21: failed card confirmations an applicant may have in a 24 h window before the order closes (ATTEMPTS_EXHAUSTED) and new attempts are refused. */
export const FAILED_CONFIRM_CAP = 10;
export const FAILED_CONFIRM_WINDOW_MS = 24 * 3_600_000;
/** R1b M-29: calls per applicant and minute to the routes that fan out to the payment vendor (order creation; payment-session makes two vendor reads per call). */
export const PAYMENT_ROUTE_BUDGET_PER_MIN = 20;
/** `GET /orders`: how many settled orders follow the open ones. */
export const SETTLED_ORDERS_IN_LIST = 10;

export const OPEN_ORDER_STATUSES: readonly OrderStatus[] = ['PENDING_PAYMENT', 'PENDING_PARENT'];

export interface CatalogFacts {
  readonly wikiStatus: string;
  readonly verificationDepth: string;
  readonly countryIso2: string;
  readonly degreeLevel: string;
  readonly appWindowCloseAt: Date;
  readonly pricingTier: string;
}

export type CartItemVerdict = 'OK' | 'OUT_OF_CATALOG' | 'DEADLINE_BUFFER';

/** One cart line: sellable catalog entry (ACTIVE, verified, 5 countries, BSc / MSc) and > 72 h before the deadline. */
export function checkCartItem(facts: CatalogFacts | undefined, nowUtc: Date): CartItemVerdict {
  if (
    facts === undefined ||
    facts.wikiStatus !== 'ACTIVE' ||
    !SELLABLE_DEPTHS.includes(facts.verificationDepth) ||
    !SELLABLE_COUNTRIES.includes(facts.countryIso2) ||
    !SELLABLE_DEGREES.includes(facts.degreeLevel) ||
    !isPricingTier(facts.pricingTier)
  ) {
    return 'OUT_OF_CATALOG';
  }
  return checkoutLockOf(facts.appWindowCloseAt, nowUtc) ?? 'OK';
}

export function isPricingTier(v: string): v is PricingTier {
  return v === 'T1' || v === 'T2' || v === 'T3';
}

/** An open payment order without an intent is, this long after its creation, having its intent created right now (ENG-T8 A1 H-6). */
export const INTENT_ATTACH_GRACE_SECONDS = 30;

/** PEER_REFERRAL reward of a paid referee order (`credit_earn` PROMO_CREDIT PENDING_VEST). */
export function referralRewardCents(itemCount: number): bigint {
  return itemCount >= 3 ? REFERRAL_REWARD_3PLUS_CENTS : REFERRAL_REWARD_CENTS;
}

/** Formats cents as `167.00` for the verbatim copy placeholders (`{total_eur}`, `{amount_eur}`). */
export function eurAmount(cents: bigint): string {
  const sign = cents < 0n ? '-' : '';
  const abs = cents < 0n ? -cents : cents;
  return `${sign}${abs / 100n}.${(abs % 100n).toString().padStart(2, '0')}`;
}
