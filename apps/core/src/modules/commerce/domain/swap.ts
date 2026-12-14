import type { PricingTier } from '@prometheus/contracts';
import { pctHalfUp, type PriceTable } from './pricing.js';

/**
 * Pre-submission swap arithmetic (ENG-T4 §4.2 `POST /applications/:id/swap`, `F3` / `F4` / `Q5`), pure and integer:
 * no I/O, no clock. The old application's paid value is `E` (entitled value), `Pb` of it backed by PROMO_CREDIT, so
 * its "cash" part is `E - Pb`. A swap that does not raise the price never touches the card: value that does not move
 * to the new programme comes back as SWAP_CREDIT (`S`), never as a refund. UPGRADES (`N > E`, ENG-T5 `S-3`) either
 * waive a sub-EUR-0.50 delta (`B10`) or ask for a `SWAP_DELTA` payment of `delta >= 50` cents.
 */

/** One payment leg of an order item: the order and PaymentIntent that paid it and the card cents it carries. */
export interface PaymentLeg {
  readonly orderId: string;
  readonly paymentIntentId: string | null;
  readonly cardCents: bigint;
}

/** The money columns of the item being swapped away from. */
export interface SwapOrigin {
  readonly tier: PricingTier;
  readonly unitPrice: bigint;
  readonly discount: bigint;
  readonly effectiveCash: bigint;
  /** `E`. */
  readonly entitled: bigint;
  /** `Pb`. */
  readonly promoBacked: bigint;
  readonly legs: readonly PaymentLeg[];
}

/** The money columns the replacement item is inserted with (`L-2`: all written explicitly on INSERT). */
export interface SwapItemMoney {
  readonly tier: PricingTier;
  readonly unitPrice: bigint;
  readonly discount: bigint;
  readonly effectiveCash: bigint;
  readonly entitled: bigint;
  readonly promoBacked: bigint;
  readonly legs: readonly PaymentLeg[];
}

export type SwapPlan =
  /** F4: same tier, EUR 0, every money column carried over unchanged. */
  | { readonly kind: 'EQUAL'; readonly item: SwapItemMoney; readonly credit: 0n }
  /** F3: `N <= E`; `credit` (`S`) is minted as SWAP_CREDIT. */
  | { readonly kind: 'DOWNGRADE'; readonly item: SwapItemMoney; readonly credit: bigint }
  /** `1 <= N - E <= 49` (B10): an instant EUR 0 swap, `E`, `Pb` and the legs unchanged (`SWAP_DELTA_WAIVED`). */
  | {
      readonly kind: 'UPGRADE_WAIVED';
      readonly item: SwapItemMoney;
      readonly credit: 0n;
      readonly delta: bigint;
    }
  /** `N - E >= 50`: a `SWAP_DELTA` order of `delta` cents must be paid first; nothing may change before. */
  | { readonly kind: 'UPGRADE_PAID'; readonly newPrice: bigint; readonly delta: bigint };

/** The Stripe minimum charge: a delta below it is waived (B10), never charged. */
export const SWAP_DELTA_MIN_CENTS = 50n;

/**
 * The Tier-1 percentage frozen with the ORIGIN order (`F4`): the percent of the campaign it was priced under (`order.campaign_pct`, whatever it was: ADR-S-T7-23b), otherwise 15% for
 * an order that was created with >= 5 applications, 10% for >= 3, else 0%.
 */
export function swapTier1Pct(originCampaignPct: number | null, originItemCount: number): bigint {
  if (originCampaignPct !== null) return BigInt(originCampaignPct);
  return originItemCount >= 5 ? 15n : originItemCount >= 3 ? 10n : 0n;
}

/** `N`: the list price of the new tier less the origin order's Tier-1 discount (round-half-up). */
export function swapNewPrice(prices: PriceTable, tier: PricingTier, tier1Pct: bigint): bigint {
  const list = prices[tier];
  return list - pctHalfUp(list, tier1Pct);
}

/**
 * ENG-T5 section 0 rule 5 (oldest first): trims the card cents of the legs so that their sum fits `cardCap`, starting at
 * `legs[0]` and moving up. `legs[0]` stays even at 0 (the frozen-origin marker); any later leg that reaches 0 is dropped.
 * Card cents never GROW: value that was funded by SWAP_CREDIT in the origin order was not charged to the card.
 */
export function trimLegsOldestFirst(legs: readonly PaymentLeg[], cardCap: bigint): PaymentLeg[] {
  const cap = cardCap > 0n ? cardCap : 0n;
  let excess = legs.reduce((sum, l) => sum + l.cardCents, 0n) - cap;
  const out: PaymentLeg[] = [];
  for (const [i, leg] of legs.entries()) {
    const take = excess > 0n ? (leg.cardCents < excess ? leg.cardCents : excess) : 0n;
    excess -= take;
    const cardCents = leg.cardCents - take;
    if (i === 0 || cardCents > 0n) out.push({ ...leg, cardCents });
  }
  return out;
}

export function planSwap(args: {
  readonly origin: SwapOrigin;
  readonly newTier: PricingTier;
  readonly prices: PriceTable;
  readonly tier1Pct: bigint;
}): SwapPlan {
  const { origin, newTier, prices, tier1Pct } = args;
  if (newTier === origin.tier) {
    return {
      kind: 'EQUAL',
      credit: 0n,
      item: {
        tier: origin.tier,
        unitPrice: origin.unitPrice,
        discount: origin.discount,
        effectiveCash: origin.effectiveCash,
        entitled: origin.entitled,
        promoBacked: origin.promoBacked,
        legs: origin.legs,
      },
    };
  }
  const newPrice = swapNewPrice(prices, newTier, tier1Pct);
  if (newPrice > origin.entitled) {
    const delta = newPrice - origin.entitled;
    if (delta >= SWAP_DELTA_MIN_CENTS) return { kind: 'UPGRADE_PAID', newPrice, delta };
    return {
      kind: 'UPGRADE_WAIVED',
      credit: 0n,
      delta,
      item: {
        tier: newTier,
        unitPrice: prices[newTier],
        discount: prices[newTier] - origin.entitled,
        effectiveCash: origin.effectiveCash,
        entitled: origin.entitled,
        promoBacked: origin.promoBacked,
        legs: origin.legs,
      },
    };
  }
  const cash = origin.entitled - origin.promoBacked;
  const credit = cash > newPrice ? cash - newPrice : 0n;
  const promoBacked = newPrice > cash ? newPrice - cash : 0n;
  const legs = trimLegsOldestFirst(origin.legs, newPrice - promoBacked);
  return {
    kind: 'DOWNGRADE',
    credit,
    item: {
      tier: newTier,
      unitPrice: prices[newTier],
      discount: prices[newTier] - newPrice,
      effectiveCash: newPrice,
      entitled: newPrice,
      promoBacked,
      legs,
    },
  };
}
