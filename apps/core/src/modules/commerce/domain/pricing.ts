import type { AzVatRegime, CreditType, PricingCatalog, PricingTier } from '@prometheus/contracts';
import { canonicalJson, sha256Hex } from '@prometheus/kernel';
import { isValidCampaignPct, type CampaignTerms } from './campaign.js';

/**
 * ENG-T4 §3: the pure, deterministic 3-tier NON-STACKING promo waterfall + VAT split. Zero I/O; money is `bigint`
 * euro cents end to end (never a float). Property-tested with fast-check (`pricing-waterfall.test.ts`, Exit Gate 3).
 *
 *   line base (catalog x university tier)
 *   -> Tier 1: the price campaign the caller resolved (`campaign.ts`: catalogue, kill switch and seats are decided there, ADR-S-T7-23b) XOR bundle 10% / 15%
 *   -> Tier 2: at most ONE acquisition promo code (-2000 cents), only when Tier 1 is not a campaign, the order is
 *      an initial one with >= 2 items and a list subtotal >= 11500; spread pro rata (largest remainder)
 *   -> Tier 3: credits FIFO (expires_at, id): SWAP_CREDIT up to 100% of the cash; PROMO_CREDIT only on add-ons,
 *      capped at min(remaining / 2, cheapest line); Stripe minimum charge (gross 0 or >= 50 cents)
 *   -> VAT: AZ PRE_STS_BETA 0 / AZ POST_STS 18% inclusive; KZ / GE / UZ only with a configured registration.
 */
export const PROMO_CODE_DISCOUNT_CENTS = 2000n;
export const MIN_INITIAL_ITEMS = 2;
export const MIN_INITIAL_LIST_SUBTOTAL_CENTS = 11500n;
export const STRIPE_MIN_CHARGE_CENTS = 50n;
/** ENG-T4 §3 display hint only (`approx_azn`), never a stored amount. */
export const AZN_PER_EUR_X100 = 188n;
/** Residence countries with a $0 statutory VAT threshold: checkout needs a configured VAT registration (TIN). */
export const REGISTRATION_REQUIRED_JURISDICTIONS: readonly string[] = ['KZ', 'GE', 'UZ'];

export type VatJurisdiction = 'AZ' | 'KZ' | 'GE' | 'UZ' | 'UA';

/** CIS statutory VAT rates in basis points (ENG-T4 §3 M-5 / B11): code constants, never configuration. */
export const VAT_RATE_BPS: Readonly<Record<VatJurisdiction, bigint>> = {
  AZ: 1800n,
  KZ: 1600n,
  GE: 1800n,
  UZ: 1200n,
  UA: 2000n,
};

export type PriceTable = Readonly<Record<PricingTier, bigint>>;

export interface PricedLineInput {
  readonly programId: string;
  readonly admissionSeason: string;
  readonly tier: PricingTier;
}

export interface CreditHeadInput {
  readonly id: string;
  readonly type: CreditType;
  readonly amount: bigint;
  /** Epoch milliseconds of `expires_at` (FIFO order key). */
  readonly expiresAtMs: number;
}

export type PromoKind = 'PEER_REFERRAL' | 'IELTS_PARTNER' | 'AMBASSADOR';

export interface PromoCodeInput {
  readonly code: string;
  readonly kind: PromoKind;
  readonly active: boolean;
  readonly ownerApplicantId: string | null;
}

export interface TaxContext {
  /** `applicant.residence_country`. */
  readonly jurisdiction: string;
  readonly azVatRegime: AzVatRegime;
  /** Configured VAT registration numbers; the rates are the `VAT_RATE_BPS` constants. */
  readonly vatTin: Readonly<Partial<Record<VatJurisdiction, string>>>;
}

export interface WaterfallInput {
  readonly catalog: PricingCatalog;
  readonly prices: PriceTable;
  readonly lines: readonly PricedLineInput[];
  readonly applicantId: string;
  /** `applicant.status === 'ACTIVE_APPLICANT'` (add-on order). */
  readonly isAddOn: boolean;
  /** The campaign this order takes, resolved by `resolveCampaign` (the waterfall knows no catalogue rule, cap or kill switch); null: none. Ignored for an add-on. */
  readonly campaign: CampaignTerms | null;
  /** The submitted code, resolved (undefined: none submitted or unknown). */
  readonly promo: PromoCodeInput | undefined;
  /** True when a code was submitted but does not exist. */
  readonly promoUnknown: boolean;
  readonly credits: readonly CreditHeadInput[];
  readonly tax: TaxContext;
}

export type Tier1Kind = 'CAMPAIGN' | 'BUNDLE_10' | 'BUNDLE_15' | 'NONE';

export type PromoStatus =
  'NONE' | 'APPLIED' | 'UNKNOWN_CODE' | 'INACTIVE' | 'SELF_REFERRAL' | 'BLOCKED_BY_CAMPAIGN' | 'NOT_ELIGIBLE';

export type VatBlockState = 'BETA_BANK_WITHHOLDING_NOTICE' | 'VAT_18_INCLUDED_BADGE' | 'VAT_INCLUDED' | null;

export interface PricedLine {
  readonly programId: string;
  readonly admissionSeason: string;
  readonly tier: PricingTier;
  readonly unitPrice: bigint;
  readonly tier1Discount: bigint;
  readonly promoDiscount: bigint;
  /** `unitPrice - tier1Discount - promoDiscount`; Σ effectiveCash = cashBeforeCredits. */
  readonly effectiveCash: bigint;
}

export interface CreditAllocation {
  readonly headId: string;
  readonly type: CreditType;
  readonly amount: bigint;
}

export interface Totals {
  readonly listSubtotal: bigint;
  readonly tier1Discount: bigint;
  readonly promoDiscount: bigint;
  readonly cashBeforeCredits: bigint;
  readonly swapCreditUsed: bigint;
  readonly promoCreditUsed: bigint;
  readonly gross: bigint;
  readonly vat: bigint;
  readonly net: bigint;
  readonly vatBlockState: VatBlockState;
  readonly approxAzn: bigint;
}

export interface PricedOrder {
  readonly catalog: PricingCatalog;
  readonly isAddOn: boolean;
  readonly tier1Kind: Tier1Kind;
  /** The campaign that discounted Tier 1 (null: none); its id and percent are bound into the priced hash. */
  readonly campaign: CampaignTerms | null;
  readonly promoCode: string | null;
  readonly promoKind: PromoKind | null;
  readonly promoStatus: PromoStatus;
  readonly lines: readonly PricedLine[];
  readonly totals: Totals;
  /** Which credit heads fund the order (NOT part of the priced hash: equal totals price equally). */
  readonly allocations: readonly CreditAllocation[];
  readonly taxJurisdiction: string;
  readonly azVatRegime: AzVatRegime;
  /** Swap deltas only (review M-11): cents below the Stripe minimum that were waived instead of charged. */
  readonly waivedBelowMinimumCents?: bigint;
}

export type WaterfallError = 'MIN_CART_2_APPS_115_EUR' | 'VAT_REGISTRATION_PENDING' | 'EMPTY_CART';

export type WaterfallResult =
  | { readonly ok: true; readonly priced: PricedOrder }
  | { readonly ok: false; readonly error: WaterfallError };

// ---- integer helpers ---------------------------------------------------------------------------------------

/** round-half-up of `value * pct / 100` for non-negative values. */
export function pctHalfUp(value: bigint, pct: bigint): bigint {
  return (value * pct + 50n) / 100n;
}

const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);
const max = (a: bigint, b: bigint): bigint => (a > b ? a : b);

/**
 * Splits `amount` over `weights` pro rata with the largest-remainder method: Σ shares === amount exactly, and each
 * share differs from its exact quota by < 1 cent. Ties go to the earlier line (deterministic).
 */
export function largestRemainderSplit(amount: bigint, weights: readonly bigint[]): bigint[] {
  const total = weights.reduce((a, w) => a + w, 0n);
  if (total <= 0n) throw new RangeError('largestRemainderSplit needs a positive total weight');
  const floors = weights.map((w) => (amount * w) / total);
  const remainders = weights.map((w, i) => ({ i, r: (amount * w) % total }));
  let left = amount - floors.reduce((a, f) => a + f, 0n);
  remainders.sort((a, b) => (a.r === b.r ? a.i - b.i : a.r > b.r ? -1 : 1));
  const shares = [...floors];
  for (const { i } of remainders) {
    if (left === 0n) break;
    shares[i] = (shares[i] ?? 0n) + 1n;
    left -= 1n;
  }
  return shares;
}

// ---- stages ------------------------------------------------------------------------------------------------

function tier1(input: WaterfallInput, bases: readonly bigint[]): { kind: Tier1Kind; discounts: bigint[] } {
  if (input.campaign !== null && !input.isAddOn) {
    // resolveCampaign never hands over a percent outside 1..90; reaching here with one is a programming error and must not price
    if (!isValidCampaignPct(input.campaign.pct)) throw new RangeError('CAMPAIGN_PCT_OUT_OF_RANGE');
    const pct = BigInt(input.campaign.pct);
    return { kind: 'CAMPAIGN', discounts: bases.map((b) => pctHalfUp(b, pct)) };
  }
  const n = bases.length;
  const pct = n >= 5 ? 15n : n >= 3 ? 10n : 0n;
  return {
    kind: pct === 15n ? 'BUNDLE_15' : pct === 10n ? 'BUNDLE_10' : 'NONE',
    discounts: bases.map((b) => pctHalfUp(b, pct)),
  };
}

function promoStatus(input: WaterfallInput, campaignApplied: boolean, listSubtotal: bigint): PromoStatus {
  if (input.promo === undefined) return input.promoUnknown ? 'UNKNOWN_CODE' : 'NONE';
  if (campaignApplied) return 'BLOCKED_BY_CAMPAIGN';
  if (
    input.isAddOn ||
    input.lines.length < MIN_INITIAL_ITEMS ||
    listSubtotal < MIN_INITIAL_LIST_SUBTOTAL_CENTS
  ) {
    return 'NOT_ELIGIBLE';
  }
  if (!input.promo.active) return 'INACTIVE';
  if (input.promo.ownerApplicantId === input.applicantId) return 'SELF_REFERRAL';
  return 'APPLIED';
}

/** FIFO credit allocation up to `target` cents of one credit type. */
function allocate(heads: readonly CreditHeadInput[], type: CreditType, target: bigint): CreditAllocation[] {
  const out: CreditAllocation[] = [];
  let left = target;
  for (const h of heads) {
    if (left <= 0n) break;
    if (h.type !== type || h.amount <= 0n) continue;
    const take = min(h.amount, left);
    out.push({ headId: h.id, type, amount: take });
    left -= take;
  }
  return out;
}

/** Removes `cents` from the allocations of `type`, starting with the LAST taken (the FIFO prefix is kept). */
function trim(allocations: CreditAllocation[], type: CreditType, cents: bigint): bigint {
  let left = cents;
  for (let i = allocations.length - 1; i >= 0 && left > 0n; i -= 1) {
    const a = allocations[i];
    if (a === undefined || a.type !== type) continue;
    const cut = min(a.amount, left);
    left -= cut;
    if (cut === a.amount) allocations.splice(i, 1);
    else allocations[i] = { ...a, amount: a.amount - cut };
  }
  return cents - left;
}

const sumOf = (allocations: readonly CreditAllocation[], type: CreditType): bigint =>
  allocations.filter((a) => a.type === type).reduce((acc, a) => acc + a.amount, 0n);

export interface CreditStage {
  readonly allocations: readonly CreditAllocation[];
  readonly swapCreditUsed: bigint;
  readonly promoCreditUsed: bigint;
  readonly gross: bigint;
}

/**
 * Tier 3 (shared by carts and swap deltas): SWAP_CREDIT up to 100% of the cash, PROMO_CREDIT only on add-ons and at
 * most min(remaining / 2, cheapest line), then the Stripe minimum charge guard (gross is 0 or >= 50 cents).
 */
export function applyCredits(
  cash: bigint,
  minLine: bigint,
  isAddOn: boolean,
  credits: readonly CreditHeadInput[],
): CreditStage {
  const heads = [...credits].sort((a, b) =>
    a.expiresAtMs === b.expiresAtMs
      ? a.id < b.id
        ? -1
        : a.id > b.id
          ? 1
          : 0
      : a.expiresAtMs - b.expiresAtMs,
  );
  const allocations = allocate(heads, 'SWAP_CREDIT', cash);
  const rem = cash - sumOf(allocations, 'SWAP_CREDIT');
  if (isAddOn && rem > 0n) allocations.push(...allocate(heads, 'PROMO_CREDIT', min(rem / 2n, minLine)));
  let gross = cash - sumOf(allocations, 'SWAP_CREDIT') - sumOf(allocations, 'PROMO_CREDIT');
  if (gross > 0n && gross < STRIPE_MIN_CHARGE_CENTS) {
    // give back just enough credit for a chargeable 50 cents (promo credit first, it is the scarcer reward)
    const need = STRIPE_MIN_CHARGE_CENTS - gross;
    const backPromo = trim(allocations, 'PROMO_CREDIT', need);
    trim(allocations, 'SWAP_CREDIT', need - backPromo);
    gross = cash - sumOf(allocations, 'SWAP_CREDIT') - sumOf(allocations, 'PROMO_CREDIT');
  }
  return {
    allocations,
    swapCreditUsed: sumOf(allocations, 'SWAP_CREDIT'),
    promoCreditUsed: sumOf(allocations, 'PROMO_CREDIT'),
    gross,
  };
}

/**
 * H10 (TECH_CONSULT-9): the credits of a paid-upgrade (`SWAP_DELTA`, `delta >= 50`) order. SWAP_CREDIT first, backed off so
 * that the remainder is never 1..49 cents; PROMO_CREDIT then covers at most half of the remainder and always leaves a
 * chargeable 50 cents. No Beta seat count, no promo code, no F2 floor (the delta is exempt from GR-TAX-007).
 */
export function applyUpgradeCredits(delta: bigint, credits: readonly CreditHeadInput[]): CreditStage {
  const heads = [...credits].sort((a, b) =>
    a.expiresAtMs === b.expiresAtMs
      ? a.id < b.id
        ? -1
        : a.id > b.id
          ? 1
          : 0
      : a.expiresAtMs - b.expiresAtMs,
  );
  const availSwap = heads.filter((h) => h.type === 'SWAP_CREDIT').reduce((a, h) => a + h.amount, 0n);
  const availPromo = heads.filter((h) => h.type === 'PROMO_CREDIT').reduce((a, h) => a + h.amount, 0n);
  let swapUsed = min(availSwap, delta);
  const left = delta - swapUsed;
  if (left > 0n && left < STRIPE_MIN_CHARGE_CENTS) swapUsed = delta - STRIPE_MIN_CHARGE_CENTS;
  const rem = delta - swapUsed;
  const promo =
    rem >= STRIPE_MIN_CHARGE_CENTS ? min(availPromo, min(rem / 2n, rem - STRIPE_MIN_CHARGE_CENTS)) : 0n;
  const allocations = [
    ...allocate(heads, 'SWAP_CREDIT', swapUsed),
    ...allocate(heads, 'PROMO_CREDIT', promo),
  ];
  return { allocations, swapCreditUsed: swapUsed, promoCreditUsed: promo, gross: rem - promo };
}

export type VatSplit =
  | { readonly ok: true; readonly vat: bigint; readonly net: bigint; readonly state: VatBlockState }
  | { readonly ok: false };

/** Inclusive VAT at `rateBps`: half-up of gross * rate / (1 + rate); AZ 18%: (gross * 18 + 59) / 118 exactly. */
export function inclusiveVat(gross: bigint, rateBps: bigint): bigint {
  const denominator = 10_000n + rateBps;
  return (gross * rateBps + denominator / 2n) / denominator;
}

export function splitVat(gross: bigint, tax: TaxContext): VatSplit {
  if (REGISTRATION_REQUIRED_JURISDICTIONS.includes(tax.jurisdiction)) {
    const j = tax.jurisdiction as 'KZ' | 'GE' | 'UZ';
    if (tax.vatTin[j] === undefined) return { ok: false };
    const vat = inclusiveVat(gross, VAT_RATE_BPS[j]);
    return { ok: true, vat, net: gross - vat, state: 'VAT_INCLUDED' };
  }
  if (tax.jurisdiction === 'UA') {
    // 20% only once the UA registration exists; before that the sale carries no VAT (spec: `'UA'` when vat_tin.UA set)
    if (tax.vatTin.UA === undefined) return { ok: true, vat: 0n, net: gross, state: null };
    const vat = inclusiveVat(gross, VAT_RATE_BPS.UA);
    return { ok: true, vat, net: gross - vat, state: 'VAT_INCLUDED' };
  }
  if (tax.jurisdiction === 'AZ') {
    if (tax.azVatRegime === 'PRE_STS_BETA') {
      return { ok: true, vat: 0n, net: gross, state: 'BETA_BANK_WITHHOLDING_NOTICE' };
    }
    const vat = inclusiveVat(gross, VAT_RATE_BPS.AZ);
    return { ok: true, vat, net: gross - vat, state: 'VAT_18_INCLUDED_BADGE' };
  }
  return { ok: true, vat: 0n, net: gross, state: null };
}

/** `approx_azn = ceil(gross_eur * 1.88)` in whole manat, computed exactly in integers. */
export function approxAzn(gross: bigint): bigint {
  return (gross * AZN_PER_EUR_X100 + 9_999n) / 10_000n;
}

// ---- the waterfall -----------------------------------------------------------------------------------------

export function priceCart(input: WaterfallInput): WaterfallResult {
  if (input.lines.length === 0) return { ok: false, error: 'EMPTY_CART' };
  const bases = input.lines.map((l) => input.prices[l.tier]);
  const listSubtotal = bases.reduce((a, b) => a + b, 0n);
  // GR-TAX-007: an initial order needs >= 2 applications AND >= 115.00 EUR pre-discount
  if (
    !input.isAddOn &&
    (input.lines.length < MIN_INITIAL_ITEMS || listSubtotal < MIN_INITIAL_LIST_SUBTOTAL_CENTS)
  ) {
    return { ok: false, error: 'MIN_CART_2_APPS_115_EUR' };
  }
  const t1 = tier1(input, bases);
  const campaignApplied = t1.kind === 'CAMPAIGN';
  const afterTier1 = bases.map((b, i) => b - (t1.discounts[i] ?? 0n));
  const status = promoStatus(input, campaignApplied, listSubtotal);
  const promoShares =
    status === 'APPLIED'
      ? largestRemainderSplit(PROMO_CODE_DISCOUNT_CENTS, afterTier1)
      : afterTier1.map(() => 0n);
  const lines: PricedLine[] = input.lines.map((l, i) => {
    const unitPrice = bases[i] ?? 0n;
    const tier1Discount = t1.discounts[i] ?? 0n;
    const promoDiscount = promoShares[i] ?? 0n;
    return {
      programId: l.programId,
      admissionSeason: l.admissionSeason,
      tier: l.tier,
      unitPrice,
      tier1Discount,
      promoDiscount,
      effectiveCash: unitPrice - tier1Discount - promoDiscount,
    };
  });
  const cashBeforeCredits = lines.reduce((a, l) => a + l.effectiveCash, 0n);
  const minLine = lines.reduce((m, l) => min(m, l.effectiveCash), lines[0]?.effectiveCash ?? 0n);
  const credits = applyCredits(cashBeforeCredits, minLine, input.isAddOn, input.credits);
  const vat = splitVat(credits.gross, input.tax);
  if (!vat.ok) return { ok: false, error: 'VAT_REGISTRATION_PENDING' };
  return {
    ok: true,
    priced: {
      catalog: input.catalog,
      isAddOn: input.isAddOn,
      tier1Kind: t1.kind,
      campaign: campaignApplied ? input.campaign : null,
      promoCode: status === 'APPLIED' && input.promo !== undefined ? input.promo.code : null,
      promoKind: status === 'APPLIED' && input.promo !== undefined ? input.promo.kind : null,
      promoStatus: status,
      lines,
      totals: {
        listSubtotal,
        tier1Discount: t1.discounts.reduce((a, d) => a + d, 0n),
        promoDiscount: status === 'APPLIED' ? PROMO_CODE_DISCOUNT_CENTS : 0n,
        cashBeforeCredits,
        swapCreditUsed: credits.swapCreditUsed,
        promoCreditUsed: credits.promoCreditUsed,
        gross: credits.gross,
        vat: vat.vat,
        net: vat.net,
        vatBlockState: vat.state,
        approxAzn: approxAzn(credits.gross),
      },
      allocations: credits.allocations,
      taxJurisdiction: input.tax.jurisdiction,
      azVatRegime: input.tax.azVatRegime,
    },
  };
}

/** The canonical, hashable view of a priced order (bigints as decimal strings; credit allocations excluded). */
export function pricedView(p: PricedOrder): Record<string, unknown> {
  const t = p.totals;
  return {
    catalog: p.catalog,
    is_add_on: p.isAddOn,
    tier1_kind: p.tier1Kind,
    campaign_id: p.campaign?.id ?? null,
    campaign_pct: p.campaign?.pct ?? null,
    promo_code: p.promoCode,
    promo_status: p.promoStatus,
    tax_jurisdiction: p.taxJurisdiction,
    az_vat_regime: p.azVatRegime,
    lines: p.lines.map((l) => ({
      program_id: l.programId,
      admission_season: l.admissionSeason,
      tier: l.tier,
      unit_price: l.unitPrice.toString(),
      tier1_discount: l.tier1Discount.toString(),
      promo_discount: l.promoDiscount.toString(),
      effective_cash: l.effectiveCash.toString(),
    })),
    totals: {
      list_subtotal: t.listSubtotal.toString(),
      tier1_discount: t.tier1Discount.toString(),
      promo_discount: t.promoDiscount.toString(),
      cash_before_credits: t.cashBeforeCredits.toString(),
      swap_credit_used: t.swapCreditUsed.toString(),
      promo_credit_used: t.promoCreditUsed.toString(),
      gross: t.gross.toString(),
      vat: t.vat.toString(),
      net: t.net.toString(),
    },
  };
}

/** `priced_sha256`: SHA-256 of the canonical priced view (a credit / catalog / VAT change changes it). */
export function pricedSha256(p: PricedOrder): string {
  return sha256Hex(canonicalJson(pricedView(p)));
}

export { max as maxCents, min as minCents };
