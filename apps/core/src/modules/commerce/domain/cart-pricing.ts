import type { BaselineFacts } from './material-baseline.js';
import type { AzVatRegime, CartItem, PricingCatalog } from '@prometheus/contracts';
import {
  applyUpgradeCredits,
  STRIPE_MIN_CHARGE_CENTS,
  approxAzn,
  priceCart,
  pricedSha256,
  splitVat,
  type CreditHeadInput,
  type PriceTable,
  type PricedOrder,
  type PromoCodeInput,
  type VatJurisdiction,
} from './pricing.js';
import { resolveCampaign, type ActiveCampaign, type CampaignStanding } from './campaign.js';
import { checkCartItem, isPricingTier, type CatalogFacts } from './rules.js';

/**
 * Pure assembly of a priced cart from the facts read in ONE transaction (wiki catalog entries, catalog prices,
 * promo code, the campaign in force and its seats, credit heads). Quotes, order creation and `/pay/checkout` re-validation all
 * call exactly this, so a re-run over unchanged state reproduces the quote's `priced_sha256` bit for bit.
 */
export interface CatalogEntry extends CatalogFacts {
  readonly programId: string;
  readonly admissionSeason: string;
  readonly programSeasonSpecId: string;
  readonly programName: string;
  readonly universityName: string;
  readonly officialPortalFeeEurCents: bigint | null;
  /** The Wiki facts a new order item freezes as its material-change baseline (architect ruling 1). */
  readonly baselineFacts: BaselineFacts;
}

export const catalogKey = (programId: string, admissionSeason: string): string =>
  `${programId}|${admissionSeason}`;

export interface PricingState {
  readonly entries: ReadonlyMap<string, CatalogEntry>;
  /** The price list in force and its price-set id (ADR-S-T7-23): the order created from this state is pinned to it. */
  readonly priceSetId: string;
  readonly prices: PriceTable;
  readonly promo: PromoCodeInput | undefined;
  readonly promoUnknown: boolean;
  /** The campaign in force and its seats now (ADR-S-T7-23b); `resolveCampaign` decides, per order, whether it applies. */
  readonly campaign: CampaignStanding;
  /** Whether this buyer may take a seat of it (true when the price takes no seat at all). */
  readonly buyerMayHoldSeat: boolean;
  readonly credits: readonly CreditHeadInput[];
  /**
   * B17 / M-3 / A6: the applicant's CURRENT profile version and the `(program, season)` keys present in
   * `matching.eligibility_match` for it, read in ONE statement. No version (no profile) means nothing is sellable.
   * There is no bypass: a key missing from `matched` is `OUT_OF_CATALOG`.
   */
  readonly eligibility: {
    readonly profileVersion: number | null;
    readonly matched: ReadonlySet<string>;
  };
}

export interface PricingContext {
  readonly applicantId: string;
  readonly isAddOn: boolean;
  readonly residenceCountry: string;
  readonly nowUtc: Date;
  readonly catalog: PricingCatalog;
  readonly azVatRegime: AzVatRegime;
  /** The operator's campaign kill switch. */
  readonly campaignsEnabled: boolean;
  readonly vatTin: Readonly<Partial<Record<VatJurisdiction, string>>>;
}

export interface PricedCart {
  readonly priced: PricedOrder;
  /** The campaign that discounted this cart, with its display terms (null when none applied; its id and percent are `priced.campaign`). */
  readonly appliedCampaign: ActiveCampaign | null;
  /** The price set the cart was priced from; the order pins it. */
  readonly priceSetId: string;
  readonly pricedSha256: string;
  /** The profile version every line was matched under (frozen into `order.priced_inputs_json`). */
  readonly matchedProfileVersion: number;
  /** SWAP_DELTA only: the facts the delta was derived from. */
  readonly swap?: SwapFacts;
  readonly lines: ReadonlyArray<{
    readonly programId: string;
    readonly admissionSeason: string;
    readonly programSeasonSpecId: string;
    readonly programName: string;
    readonly universityName: string;
    readonly officialPortalFeeEurCents: bigint | null;
    readonly baselineFacts: BaselineFacts;
  }>;
}

export type PricingFailure =
  | { readonly kind: 'OUT_OF_CATALOG' | 'DEADLINE_BUFFER'; readonly programId: string }
  | {
      readonly kind: 'MIN_CART_2_APPS_115_EUR' | 'VAT_REGISTRATION_PENDING' | 'EMPTY_CART' | 'DUPLICATE_ITEM';
    }
  /** A SWAP_DELTA that cannot be quoted / created: the swap's own refusal (404 / 409 SWAP_LOCKED / 409 / 422). */
  | {
      readonly kind: 'SWAP_REFUSED';
      readonly code: 'NOT_FOUND' | 'SWAP_LOCKED' | 'STATE_CONFLICT' | 'OUT_OF_CATALOG' | 'DEADLINE_BUFFER';
      readonly detail?: string;
    };

export type PricingOutcome =
  { readonly ok: true; readonly cart: PricedCart } | { readonly ok: false; readonly failure: PricingFailure };

/**
 * The priced lines of `items`, or the first reason none can be sold. The profile version is checked ONCE, before any line: a
 * buyer with no matched profile has an empty catalogue, including for an empty cart, and every later use gets a plain number.
 */
function lineFacts(items: readonly CartItem[], state: PricingState, now: Date) {
  const profileVersion = state.eligibility.profileVersion;
  if (profileVersion === null) {
    return {
      ok: false as const,
      failure: { kind: 'OUT_OF_CATALOG' as const, programId: items[0]?.program_id ?? '' },
    };
  }
  const seen = new Set<string>();
  const lines: CatalogEntry[] = [];
  for (const item of items) {
    const key = catalogKey(item.program_id, item.admission_season);
    if (seen.has(key)) return { ok: false as const, failure: { kind: 'DUPLICATE_ITEM' as const } };
    seen.add(key);
    if (!state.eligibility.matched.has(key)) {
      return {
        ok: false as const,
        failure: { kind: 'OUT_OF_CATALOG' as const, programId: item.program_id },
      };
    }
    const entry = state.entries.get(key);
    const verdict = checkCartItem(entry, now);
    if (verdict !== 'OK' || entry === undefined) {
      return {
        ok: false as const,
        failure: {
          kind: verdict === 'OK' ? ('OUT_OF_CATALOG' as const) : verdict,
          programId: item.program_id,
        },
      };
    }
    lines.push(entry);
  }
  return { ok: true as const, lines, profileVersion };
}

const describe = (e: CatalogEntry) => ({
  programId: e.programId,
  admissionSeason: e.admissionSeason,
  programSeasonSpecId: e.programSeasonSpecId,
  programName: e.programName,
  universityName: e.universityName,
  officialPortalFeeEurCents: e.officialPortalFeeEurCents,
  baselineFacts: e.baselineFacts,
});

export function priceFromState(
  items: readonly CartItem[],
  promoCode: string | null,
  state: PricingState,
  ctx: PricingContext,
): PricingOutcome {
  const facts = lineFacts(items, state, ctx.nowUtc);
  if (!facts.ok) return facts;
  const campaign = resolveCampaign(state.campaign.active, {
    catalog: ctx.catalog,
    isAddOn: ctx.isAddOn,
    orderKind: 'CART',
    campaignsEnabled: ctx.campaignsEnabled,
    seatsTaken: state.campaign.seatsTaken,
    buyerMayHoldSeat: state.buyerMayHoldSeat,
  });
  const result = priceCart({
    catalog: ctx.catalog,
    prices: state.prices,
    lines: facts.lines.map((e) => ({
      programId: e.programId,
      admissionSeason: e.admissionSeason,
      tier: isPricingTier(e.pricingTier) ? e.pricingTier : 'T3',
    })),
    applicantId: ctx.applicantId,
    isAddOn: ctx.isAddOn,
    campaign,
    promo: promoCode === null ? undefined : state.promo,
    promoUnknown: promoCode !== null && state.promoUnknown,
    credits: state.credits,
    tax: {
      jurisdiction: ctx.residenceCountry,
      azVatRegime: ctx.azVatRegime,
      vatTin: ctx.vatTin,
    },
  });
  if (!result.ok) return { ok: false, failure: { kind: result.error } };
  return {
    ok: true,
    cart: {
      priced: result.priced,
      appliedCampaign: campaign === null ? null : state.campaign.active,
      priceSetId: state.priceSetId,
      pricedSha256: pricedSha256(result.priced),
      matchedProfileVersion: facts.profileVersion,
      lines: facts.lines.map(describe),
    },
  };
}

/** The frozen facts a SWAP_DELTA price was derived from (ENG-T5 section 3.2): written into `order.priced_inputs_json`. */
export interface SwapFacts {
  readonly applicationId: string;
  readonly oldItemId: string;
  /** `E` of the item being upgraded. */
  readonly oldEntitledCents: bigint;
  /** `N`: the new tier's price in the ORIGIN catalogue less the origin order's Tier-1 discount. */
  readonly newPriceCents: bigint;
  /** `N - E >= 50`. */
  readonly deltaCents: bigint;
}

/**
 * A paid upgrade swap (ENG-T5 section 3.2, `S-3`): ONE line for the new programme whose cash is the `delta` (the value
 * already paid for the old application is its discount), then H10 credits and the shared VAT split. No campaign
 * seat count, no promo code, no `B10` cart floor (the delta is exempt from GR-TAX-007), `isAddOn` is irrelevant:
 * the buyer is by definition an applicant who already paid.
 */
export function priceSwapDelta(args: {
  readonly item: CartItem;
  readonly facts: SwapFacts;
  readonly listPriceCents: bigint;
  readonly state: PricingState;
  readonly ctx: PricingContext;
}): PricingOutcome {
  const { item, facts, listPriceCents, state, ctx } = args;
  const looked = lineFacts([item], state, ctx.nowUtc);
  if (!looked.ok) return looked;
  const entry = looked.lines[0];
  if (entry === undefined || !isPricingTier(entry.pricingTier)) {
    return { ok: false, failure: { kind: 'OUT_OF_CATALOG', programId: item.program_id } };
  }
  const delta = facts.deltaCents;
  if (delta < STRIPE_MIN_CHARGE_CENTS)
    return {
      ok: false,
      failure: { kind: 'SWAP_REFUSED', code: 'STATE_CONFLICT', detail: 'not a paid upgrade' },
    };
  const credits = applyUpgradeCredits(delta, state.credits);
  const vat = splitVat(credits.gross, {
    jurisdiction: ctx.residenceCountry,
    azVatRegime: ctx.azVatRegime,
    vatTin: ctx.vatTin,
  });
  if (!vat.ok) return { ok: false, failure: { kind: 'VAT_REGISTRATION_PENDING' } };
  const priced: PricedOrder = {
    catalog: ctx.catalog,
    isAddOn: true,
    tier1Kind: 'NONE',
    campaign: null,
    promoCode: null,
    promoKind: null,
    promoStatus: 'NONE',
    lines: [
      {
        programId: entry.programId,
        admissionSeason: entry.admissionSeason,
        tier: entry.pricingTier,
        unitPrice: listPriceCents,
        tier1Discount: listPriceCents - delta,
        promoDiscount: 0n,
        effectiveCash: delta,
      },
    ],
    totals: {
      listSubtotal: listPriceCents,
      tier1Discount: listPriceCents - delta,
      promoDiscount: 0n,
      cashBeforeCredits: delta,
      swapCreditUsed: credits.swapCreditUsed,
      promoCreditUsed: credits.promoCreditUsed,
      gross: credits.gross,
      vat: vat.vat,
      net: vat.net,
      vatBlockState: vat.state,
      approxAzn: approxAzn(credits.gross),
    },
    allocations: credits.allocations,
    taxJurisdiction: ctx.residenceCountry,
    azVatRegime: ctx.azVatRegime,
  };
  return {
    ok: true,
    cart: {
      priced,
      appliedCampaign: null,
      priceSetId: state.priceSetId,
      pricedSha256: pricedSha256(priced),
      matchedProfileVersion: looked.profileVersion,
      lines: [describe(entry)],
      swap: facts,
    },
  };
}
