import type { Totals } from './pricing.js';

/**
 * Contribution margin of a cash order after VAT, card processing and the maximum acquisition bounty (ENG-T4 §6
 * Gate 3: worst-case OPTION_C margin >= 49%). Pure integer arithmetic in basis points.
 *
 * [ASSUMPTION — UPSTREAM-FLAGGED] The vault engineering spec names the floor but not the formula or the card-fee
 * constants. This module states them explicitly so the property suite is reproducible:
 *   margin = (net - card_fee(gross) - bounty) / net,   card_fee = 3.25% + 0.25 EUR (Stripe EE, international card)
 * and the bounty is the 35.00 EUR maximum whenever a Tier-2 code was applied (partner / ambassador payout).
 */
export interface MarginAssumptions {
  readonly cardFeeBps: bigint;
  readonly cardFeeFixedCents: bigint;
  readonly maxBountyCents: bigint;
}

export const DEFAULT_MARGIN_ASSUMPTIONS: MarginAssumptions = {
  cardFeeBps: 325n,
  cardFeeFixedCents: 25n,
  maxBountyCents: 3500n,
};

export function cardFeeCents(gross: bigint, a: MarginAssumptions): bigint {
  if (gross === 0n) return 0n;
  return (gross * a.cardFeeBps + 9_999n) / 10_000n + a.cardFeeFixedCents;
}

/** Contribution-margin floor: 49.00%, or 48.50% for UA sales that carry 20% VAT (ENG-T4 §3 floor, l.1473). */
export function marginFloorBps(jurisdiction: string, uaTinSet: boolean): bigint {
  return jurisdiction === 'UA' && uaTinSet ? 4850n : 4900n;
}

/** Margin in basis points, or `null` for a fully credit-funded order (no cash, nothing to margin). */
export function contributionMarginBps(
  totals: Totals,
  promoApplied: boolean,
  a: MarginAssumptions = DEFAULT_MARGIN_ASSUMPTIONS,
): bigint | null {
  if (totals.net <= 0n) return null;
  const bounty = promoApplied ? a.maxBountyCents : 0n;
  return ((totals.net - cardFeeCents(totals.gross, a) - bounty) * 10_000n) / totals.net;
}
