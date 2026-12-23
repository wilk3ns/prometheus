import type { PricingCatalog, PricingTier } from '@prometheus/contracts';
import type { CampaignTerms } from './campaign.js';
import {
  DEFAULT_MARGIN_ASSUMPTIONS,
  contributionMarginBps,
  marginFloorBps,
  type MarginAssumptions,
} from './margin.js';
import {
  MIN_INITIAL_LIST_SUBTOTAL_CENTS,
  priceCart,
  type PriceTable,
  type PromoCodeInput,
  type TaxContext,
} from './pricing.js';

/**
 * ADR-S-T7-23: what a proposed price list (the three tier prices of the OPTION_C catalogue) must satisfy before it can even be proposed. Pure; the database repeats the
 * structural rules as CHECKs and definers (price_set), this module adds the margin proof they cannot state and names every violation so the form can show all of them.
 *
 * [ASSUMPTION: finance confirms] bounds 20..200 EUR per tier and at most 25% movement per tier per edit; the margin floor is ENG-T4 Gate 3 (49%, UA with 20% VAT 48.5%).
 */
export const PRICE_MIN_CENTS = 2_000n;
export const PRICE_MAX_CENTS = 20_000n;
/** A tier moves at most 25% per edit, against the list in force when the proposal is made. */
export const PRICE_MAX_STEP_PCT = 25n;

export type PriceSetViolation =
  | 'TIER_ORDER'
  | 'NOT_WHOLE_EURO'
  | 'OUT_OF_BOUNDS'
  | 'MAX_STEP_25'
  | 'MIN_CART_UNREACHABLE'
  | 'MARGIN_FLOOR'
  | 'EFFECTIVE_TOO_SOON'
  | 'CATALOG_FROZEN';

export interface PriceSetProposal {
  readonly catalog: PricingCatalog;
  readonly prices: PriceTable;
  readonly effectiveFrom: Date;
}

export interface PriceSetContext {
  /** The OPTION_C list in force when the proposal is made. */
  readonly active: PriceTable;
  readonly now: Date;
}

export interface WorstMargin {
  readonly bps: bigint;
  readonly floorBps: bigint;
  /** The basket that produced the worst margin (tiers of its lines). */
  readonly basket: readonly PricingTier[];
  readonly scenario: string;
}

export interface PriceSetValidation {
  readonly violations: readonly PriceSetViolation[];
  /** `null` when the proof was not run (the prices are not even in order). */
  readonly worstMargin: WorstMargin | null;
  /** Signed whole-percent movement of each tier against the list in force (display only). */
  readonly deltaPct: Readonly<Record<PricingTier, number>>;
}

const TIERS: readonly PricingTier[] = ['T1', 'T2', 'T3'];

/** Every multiset of `size` tiers (order is irrelevant to a price): 3 + 6 + ... + 45 = 164 baskets for 1..8 lines. */
export function tierMultisets(minSize: number, maxSize: number): PricingTier[][] {
  const out: PricingTier[][] = [];
  const grow = (size: number, from: number, acc: PricingTier[]): void => {
    if (acc.length === size) {
      out.push([...acc]);
      return;
    }
    for (let i = from; i < TIERS.length; i += 1) grow(size, i, [...acc, TIERS[i] as PricingTier]);
  };
  for (let size = minSize; size <= maxSize; size += 1) grow(size, 0, []);
  return out;
}

/** Stands for a basket whose net is not positive (no margin exists): below every floor. */
export const NO_MARGIN_BPS = -1_000_000n;

const CODE: PromoCodeInput = { code: 'PROOF', kind: 'AMBASSADOR', active: true, ownerApplicantId: null };

interface TaxScenario {
  readonly name: string;
  readonly tax: TaxContext;
  readonly floor: bigint;
}
export const TAX_SCENARIOS: readonly TaxScenario[] = [
  {
    name: 'AZ POST_STS 18%',
    tax: { jurisdiction: 'AZ', azVatRegime: 'POST_STS_INCLUSIVE', vatTin: {} },
    floor: marginFloorBps('AZ', false),
  },
  {
    name: 'AZ PRE_STS 0%',
    tax: { jurisdiction: 'AZ', azVatRegime: 'PRE_STS_BETA', vatTin: {} },
    floor: marginFloorBps('AZ', false),
  },
  {
    name: 'UA 20% (TIN set)',
    tax: { jurisdiction: 'UA', azVatRegime: 'POST_STS_INCLUSIVE', vatTin: { UA: 'PROOF' } },
    floor: marginFloorBps('UA', true),
  },
];

/** The carts one proof enumerates: every tier multiset of `minLines..maxLines`, each as every kind of order in `orders`, in every tax scenario. */
export interface ProofShape {
  readonly minLines: number;
  readonly maxLines: number;
  readonly orders: ReadonlyArray<{ readonly isAddOn: boolean; readonly withCode: boolean }>;
  /** The campaign terms applied to every cart (null: none). A campaign replaces the bundle discount and blocks the code. */
  readonly campaign: CampaignTerms | null;
  /** The cost model (card fee, bounty); the default is the stated ENG-T4 assumption. */
  readonly margin?: MarginAssumptions;
}

/**
 * The margin proof both price-change paths share (a price list, `worstMargin`; a campaign over a list, campaign-policy.ts): the WORST margin over every cart of `shape` and the basket behind it,
 * measured as headroom over the scenario's own floor (UA 48.5 %, AZ 49.0 %). `null` when no cart of the shape is sellable at all.
 */
export function proveWorstMargin(prices: PriceTable, shape: ProofShape): WorstMargin | null {
  let worst: WorstMargin | null = null;
  for (const basket of tierMultisets(shape.minLines, shape.maxLines)) {
    for (const order of shape.orders) {
      for (const s of TAX_SCENARIOS) {
        const r = priceCart({
          catalog: 'OPTION_C_VAT_INCLUSIVE',
          prices,
          lines: basket.map((tier, i) => ({ programId: `p${String(i)}`, admissionSeason: 'S', tier })),
          applicantId: 'proof',
          isAddOn: order.isAddOn,
          campaign: shape.campaign,
          promo: order.withCode ? CODE : undefined,
          promoUnknown: false,
          credits: [],
          tax: s.tax,
        });
        if (!r.ok) continue;
        const label = `${s.name}${order.isAddOn ? ', add-on' : ', initial'}${order.withCode ? ', code' : ''}`;
        const bps = contributionMarginBps(
          r.priced.totals,
          r.priced.promoCode !== null,
          shape.margin ?? DEFAULT_MARGIN_ASSUMPTIONS,
        );
        // net <= 0 has no margin: it is the worst case there is, never a skipped basket (R1b M-31)
        if (bps === null) {
          worst = { bps: NO_MARGIN_BPS, floorBps: s.floor, basket, scenario: `${label}: net <= 0` };
          continue;
        }
        // the worst is the smallest HEADROOM over the scenario's own floor, so the UA floor (48.5%) is not compared against the AZ one
        const headroom = bps - s.floor;
        if (worst === null || headroom < worst.bps - worst.floorBps)
          worst = { bps, floorBps: s.floor, basket, scenario: label };
      }
    }
  }
  return worst;
}

/**
 * ENG-T4 Gate 3 over the candidate list: every tier multiset of 1..8 lines, as an add-on (single lines exist) and as an initial order, with the worst-case
 * Tier-2 code (the 35 EUR bounty) wherever the cart may carry one, in every tax scenario. The result is the WORST margin and the basket behind it; a margin
 * below its floor is a MARGIN_FLOOR violation. Campaigns are proven separately (campaign-policy.ts) against this list.
 */
export function worstMargin(prices: PriceTable, margin?: MarginAssumptions): WorstMargin | null {
  return proveWorstMargin(prices, {
    ...(margin === undefined ? {} : { margin }),
    minLines: 1,
    maxLines: 8,
    orders: [
      { isAddOn: true, withCode: false },
      { isAddOn: true, withCode: true },
      { isAddOn: false, withCode: false },
      { isAddOn: false, withCode: true },
    ],
    campaign: null,
  });
}

const pct = (next: bigint, prev: bigint): number => Number(((next - prev) * 100n) / prev);

export function validatePriceSet(p: PriceSetProposal, ctx: PriceSetContext): PriceSetValidation {
  const { T1, T2, T3 } = p.prices;
  const violations = new Set<PriceSetViolation>();
  if (p.catalog !== 'OPTION_C_VAT_INCLUSIVE') violations.add('CATALOG_FROZEN');
  const ordered = T1 < T2 && T2 < T3;
  if (!ordered) violations.add('TIER_ORDER');
  if ([T1, T2, T3].some((v) => v % 100n !== 0n)) violations.add('NOT_WHOLE_EURO');
  if ([T1, T2, T3].some((v) => v < PRICE_MIN_CENTS || v > PRICE_MAX_CENTS)) violations.add('OUT_OF_BOUNDS');
  for (const tier of TIERS) {
    const moved = p.prices[tier] - ctx.active[tier];
    if ((moved < 0n ? -moved : moved) * 100n > ctx.active[tier] * PRICE_MAX_STEP_PCT)
      violations.add('MAX_STEP_25');
  }
  // two applications of the dearest tier must reach the initial-order floor, or no initial cart exists at all
  if (2n * T3 < MIN_INITIAL_LIST_SUBTOTAL_CENTS) violations.add('MIN_CART_UNREACHABLE');
  if (p.effectiveFrom.getTime() <= ctx.now.getTime()) violations.add('EFFECTIVE_TOO_SOON');
  let margin: WorstMargin | null = null;
  if (ordered && T1 > 0n) {
    margin = worstMargin(p.prices);
    if (margin !== null && margin.bps < margin.floorBps) violations.add('MARGIN_FLOOR');
  }
  return {
    violations: [...violations],
    worstMargin: margin,
    deltaPct: { T1: pct(T1, ctx.active.T1), T2: pct(T2, ctx.active.T2), T3: pct(T3, ctx.active.T3) },
  };
}
