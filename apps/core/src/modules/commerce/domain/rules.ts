import {
  checkoutLockOf,
  DEADLINE_BUFFER_MS,
  type OrderStatus,
  type PricingTier,
} from '@prometheus/contracts';
import { isEu27 } from '@prometheus/kernel';

/**
 * Pure commerce rules (ENG-T4 §3.1, §4): cart preconditions, the checkout Non-EU gate, payment-window lengths and
 * the order statuses that still hold a credit reservation. Zero I/O.
 */
export const SELLABLE_COUNTRIES: readonly string[] = ['IT', 'DE', 'PL', 'HU', 'TR'];
export const SELLABLE_DEGREES: readonly string[] = ['BACHELOR', 'MASTER'];
export const SELLABLE_DEPTHS: readonly string[] = ['BASELINE', 'DEEP_VERIFIED'];
/** `app_window_close_at` must be more than 72 h away (ENG-T4 §3.1 DEADLINE_BUFFER); defined once in the contracts, where the match list's `checkout_lock` reads it too. */
export { DEADLINE_BUFFER_MS };
export const QUOTE_TTL_MS = 15 * 60_000;
export const STUDENT_PAYMENT_WINDOW_MS = 3_600_000;
export const PARENT_LINK_TTL_MS = 24 * 3_600_000;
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

export interface NonEuFacts {
  readonly residenceCountry: string;
  readonly ipCountry: string | undefined;
  /** Issuing country of the payer's card, once the vendor knows it (a previous attempt, or the paid charge). */
  readonly cardBinCountry: string | undefined;
}

/**
 * GR-LEG-001 / GR-TAX-023 checkout Non-EU gate: refuse an EU resident, and an EU IP paying with an EU-issued card
 * (an EU IP alone is a travelling student: the declared, profile-gated non-EU residence stands). [DERIVED] reading of
 * "ipCountry ∈ EU27 AND card BIN / context is EU without non-EU residency proof".
 */
export function nonEuGate(f: NonEuFacts): 'ACCEPTED' | 'REJECTED' {
  if (isEu27(f.residenceCountry)) return 'REJECTED';
  // Tor exit sentinel (M-h): the checkout location cannot be established, so it fails closed
  if (f.ipCountry === 'T1') return 'REJECTED';
  if (
    f.ipCountry !== undefined &&
    isEu27(f.ipCountry) &&
    f.cardBinCountry !== undefined &&
    isEu27(f.cardBinCountry)
  ) {
    return 'REJECTED';
  }
  return 'ACCEPTED';
}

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
