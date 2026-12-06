import type { AzVatRegime, CartItem, PricingCatalog } from '@prometheus/contracts';
import {
  applyCredits,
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
import { checkCartItem, isPricingTier, type CatalogFacts } from './rules.js';

/**
 * Pure assembly of a priced cart from the facts read in ONE transaction (wiki catalog entries, catalog prices,
 * promo code, paid Founding Beta orders, credit heads). Quotes, order creation and `/pay/checkout` re-validation all
 * call exactly this, so a re-run over unchanged state reproduces the quote's `priced_sha256` bit for bit.
 */
export interface CatalogEntry extends CatalogFacts {
  readonly programId: string;
  readonly admissionSeason: string;
  readonly programSeasonSpecId: string;
  readonly programName: string;
  readonly universityName: string;
  readonly officialPortalFeeEurCents: bigint | null;
}

export const catalogKey = (programId: string, admissionSeason: string): string =>
  `${programId}|${admissionSeason}`;

export interface PricingState {
  readonly entries: ReadonlyMap<string, CatalogEntry>;
  readonly prices: PriceTable;
  readonly promo: PromoCodeInput | undefined;
  readonly promoUnknown: boolean;
  readonly paidBetaOrdersCount: number;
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
  readonly foundingBetaEnabled: boolean;
  readonly vatTin: Readonly<Partial<Record<VatJurisdiction, string>>>;
}

export interface PricedCart {
  readonly priced: PricedOrder;
  readonly pricedSha256: string;
  /** The profile version every line was matched under (frozen into `order.priced_inputs_json`). */
  readonly matchedProfileVersion: number;
  readonly lines: ReadonlyArray<{
    readonly programId: string;
    readonly admissionSeason: string;
    readonly programSeasonSpecId: string;
    readonly programName: string;
    readonly universityName: string;
    readonly officialPortalFeeEurCents: bigint | null;
  }>;
}

export type PricingFailure =
  | { readonly kind: 'OUT_OF_CATALOG' | 'DEADLINE_BUFFER'; readonly programId: string }
  | {
      readonly kind: 'MIN_CART_2_APPS_115_EUR' | 'VAT_REGISTRATION_PENDING' | 'EMPTY_CART' | 'DUPLICATE_ITEM';
    };

export type PricingOutcome =
  { readonly ok: true; readonly cart: PricedCart } | { readonly ok: false; readonly failure: PricingFailure };

function lineFacts(items: readonly CartItem[], state: PricingState, now: Date) {
  const seen = new Set<string>();
  const lines: CatalogEntry[] = [];
  for (const item of items) {
    const key = catalogKey(item.program_id, item.admission_season);
    if (seen.has(key)) return { ok: false as const, failure: { kind: 'DUPLICATE_ITEM' as const } };
    seen.add(key);
    if (state.eligibility.profileVersion === null || !state.eligibility.matched.has(key)) {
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
  return { ok: true as const, lines };
}

const describe = (e: CatalogEntry) => ({
  programId: e.programId,
  admissionSeason: e.admissionSeason,
  programSeasonSpecId: e.programSeasonSpecId,
  programName: e.programName,
  universityName: e.universityName,
  officialPortalFeeEurCents: e.officialPortalFeeEurCents,
});

export function priceFromState(
  items: readonly CartItem[],
  promoCode: string | null,
  state: PricingState,
  ctx: PricingContext,
): PricingOutcome {
  const facts = lineFacts(items, state, ctx.nowUtc);
  if (!facts.ok) return facts;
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
    foundingBetaEnabled: ctx.foundingBetaEnabled,
    paidBetaOrdersCount: state.paidBetaOrdersCount,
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
      pricedSha256: pricedSha256(result.priced),
      matchedProfileVersion: state.eligibility.profileVersion ?? 0,
      lines: facts.lines.map(describe),
    },
  };
}

/**
 * A pre-submission swap to a DEARER programme (ENG-T4 §4.1): one line at the new tier price, the cash already paid
 * for the old application counted as its discount, then the shared credit + VAT stages on the delta.
 */
export function priceSwapDelta(
  item: CartItem,
  paidCash: bigint,
  state: PricingState,
  ctx: PricingContext,
): PricingOutcome {
  const facts = lineFacts([item], state, ctx.nowUtc);
  if (!facts.ok) return facts;
  const entry = facts.lines[0];
  if (entry === undefined || !isPricingTier(entry.pricingTier)) {
    return { ok: false, failure: { kind: 'OUT_OF_CATALOG', programId: item.program_id } };
  }
  const unitPrice = state.prices[entry.pricingTier];
  const rawDiscount = paidCash < unitPrice ? paidCash : unitPrice;
  // review M-11: Stripe cannot charge 1..49 cents and there is no credit to trim back (the spec's guard only trims
  // CREDITS up to a 50-cent charge): a delta below the minimum is WAIVED (gross 0, no charge), never charged
  const rawCash = unitPrice - rawDiscount;
  const waived = rawCash > 0n && rawCash < STRIPE_MIN_CHARGE_CENTS ? rawCash : 0n;
  const discount = rawDiscount + waived;
  const cash = unitPrice - discount;
  const credits = applyCredits(cash, cash, ctx.isAddOn, state.credits);
  const vat = splitVat(credits.gross, {
    jurisdiction: ctx.residenceCountry,
    azVatRegime: ctx.azVatRegime,
    vatTin: ctx.vatTin,
  });
  if (!vat.ok) return { ok: false, failure: { kind: 'VAT_REGISTRATION_PENDING' } };
  const priced: PricedOrder = {
    catalog: ctx.catalog,
    isAddOn: ctx.isAddOn,
    tier1Kind: 'NONE',
    foundingBetaApplied: false,
    promoCode: null,
    promoKind: null,
    promoStatus: 'NONE',
    lines: [
      {
        programId: entry.programId,
        admissionSeason: entry.admissionSeason,
        tier: entry.pricingTier,
        unitPrice,
        tier1Discount: discount,
        promoDiscount: 0n,
        effectiveCash: cash,
      },
    ],
    totals: {
      listSubtotal: unitPrice,
      tier1Discount: discount,
      promoDiscount: 0n,
      cashBeforeCredits: cash,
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
    waivedBelowMinimumCents: waived,
  };
  return {
    ok: true,
    cart: {
      priced,
      pricedSha256: pricedSha256(priced),
      matchedProfileVersion: state.eligibility.profileVersion ?? 0,
      lines: [describe(entry)],
    },
  };
}
