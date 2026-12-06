import type { PricingTier } from '@prometheus/contracts';
import { pctHalfUp, type PriceTable } from './pricing.js';

/**
 * Pre-submission swap arithmetic (ENG-T4 §4.2 `POST /applications/:id/swap`, `F3` / `F4` / `Q5`), pure and integer:
 * no I/O, no clock. The old application's paid value is `E` (entitled value), `Pb` of it backed by PROMO_CREDIT, so
 * its "cash" part is `E - Pb`. The swap order never touches the card: value that does not move to the new
 * programme comes back as SWAP_CREDIT (`S`), never as a refund. UPGRADES (`N > E`) are T5 (`L4` / `S-3`).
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
  /** `N > E`: deferred to T5 (nothing may change). */
  | { readonly kind: 'UPGRADE_DEFERRED'; readonly newPrice: bigint };

/**
 * The Tier-1 percentage frozen with the ORIGIN order (`F4`): 30% for a Founding Beta order, otherwise 15% for
 * an order that was created with >= 5 applications, 10% for >= 3, else 0%.
 */
export function swapTier1Pct(foundingBetaApplied: boolean, originItemCount: number): bigint {
  if (foundingBetaApplied) return 30n;
  return originItemCount >= 5 ? 15n : originItemCount >= 3 ? 10n : 0n;
}

/** `N`: the list price of the new tier less the origin order's Tier-1 discount (round-half-up). */
export function swapNewPrice(prices: PriceTable, tier: PricingTier, tier1Pct: bigint): bigint {
  const list = prices[tier];
  return list - pctHalfUp(list, tier1Pct);
}

const clampMin = (a: bigint, b: bigint): bigint => (a < b ? a : b);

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
  if (newPrice > origin.entitled) return { kind: 'UPGRADE_DEFERRED', newPrice };
  const cash = origin.entitled - origin.promoBacked;
  const credit = cash > newPrice ? cash - newPrice : 0n;
  const promoBacked = newPrice > cash ? newPrice - cash : 0n;
  const cardCap = newPrice - promoBacked;
  const [origin0, ...rest] = origin.legs;
  // legs[0] stays the origin marker. Its card share is trimmed to the new cash part, and never GROWS: value that was
  // funded by SWAP_CREDIT in the origin order was not charged to the card, so it cannot become card-refundable.
  const legs: PaymentLeg[] =
    origin0 === undefined
      ? []
      : [{ ...origin0, cardCents: clampMin(origin0.cardCents, cardCap > 0n ? cardCap : 0n) }, ...rest];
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
