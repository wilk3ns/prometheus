/**
 * The scenario table of the price-parity golden (ADR-S-T7-23b R0), shared by the generator (`gen-price-parity-golden.mts`) and `price-parity.test.ts` so the two can never describe
 * different carts. Declarative only: the call into the waterfall belongs to each of them, because the waterfall's input changes in R1 and the golden does not.
 */
export const PRICES = {
  BETA_PRE_VAT: { T1: 4500n, T2: 6500n, T3: 8500n },
  OPTION_C_VAT_INCLUSIVE: { T1: 4900n, T2: 7200n, T3: 9500n },
} as const;

export type Tier = 'T1' | 'T2' | 'T3';
const TIERS: readonly Tier[] = ['T1', 'T2', 'T3'];

/** Every multiset of 2..8 tiers (161 carts), plus the three single-line carts of an add-on sweep. */
export function cartMultisets(includeSingles: boolean): Tier[][] {
  const out: Tier[][] = includeSingles ? TIERS.map((t) => [t]) : [];
  const rec = (n: number, from: number, acc: Tier[]): void => {
    if (acc.length === n) return void out.push([...acc]);
    for (let i = from; i < 3; i += 1) rec(n, i, [...acc, TIERS[i] as Tier]);
  };
  for (let n = 2; n <= 8; n += 1) rec(n, 0, []);
  return out;
}

export interface CreditHead {
  readonly id: string;
  readonly type: 'SWAP_CREDIT' | 'PROMO_CREDIT';
  readonly amount: bigint;
  readonly expiresAtMs: number;
}

export interface ParityScenario {
  readonly name: string;
  readonly catalog: keyof typeof PRICES;
  /** The Founding Beta kill switch and the paid count at pricing time (R1 maps both onto the campaign input). */
  readonly campaignEnabled: boolean;
  readonly paidSeats: number;
  readonly promo: boolean;
  readonly isAddOn: boolean;
  readonly singles: boolean;
  readonly credits: readonly CreditHead[];
  readonly jurisdiction: string;
}

const HEADS: readonly CreditHead[] = [
  { id: 'h-swap', type: 'SWAP_CREDIT', amount: 2000n, expiresAtMs: 1_800_000_000_000 },
  { id: 'h-promo', type: 'PROMO_CREDIT', amount: 1500n, expiresAtMs: 1_900_000_000_000 },
];

const base = {
  campaignEnabled: true,
  paidSeats: 0,
  promo: false,
  isAddOn: false,
  singles: false,
  credits: [] as readonly CreditHead[],
  jurisdiction: 'AZ',
};
const beta = { ...base, catalog: 'BETA_PRE_VAT' as const };
const optionC = { ...base, catalog: 'OPTION_C_VAT_INCLUSIVE' as const, campaignEnabled: false };

/** The first five are the original 805 rows, in their original order; the rest are the R0 extension. */
export const SCENARIOS: readonly ParityScenario[] = [
  { name: 'BETA_CAMPAIGN', ...beta },
  { name: 'BETA_CAMPAIGN_PROMO', ...beta, promo: true },
  { name: 'BETA_SEATS_FULL_PROMO', ...beta, paidSeats: 50, promo: true },
  { name: 'OPTION_C', ...optionC },
  { name: 'OPTION_C_PROMO', ...optionC, promo: true },
  { name: 'BETA_ADDON', ...beta, isAddOn: true, singles: true },
  { name: 'BETA_ADDON_PROMO', ...beta, isAddOn: true, singles: true, promo: true },
  { name: 'BETA_DISABLED', ...beta, campaignEnabled: false },
  { name: 'BETA_DISABLED_PROMO', ...beta, campaignEnabled: false, promo: true },
  { name: 'BETA_SEAT_49', ...beta, paidSeats: 49 },
  { name: 'BETA_SEAT_49_PROMO', ...beta, paidSeats: 49, promo: true },
  { name: 'BETA_SEATS_FULL', ...beta, paidSeats: 50 },
  { name: 'BETA_CREDITS', ...beta, credits: HEADS },
  { name: 'BETA_CREDITS_PROMO', ...beta, credits: HEADS, promo: true },
  { name: 'OPTION_C_CREDITS', ...optionC, credits: HEADS },
  ...['KZ', 'GE', 'UZ', 'UA'].map((jurisdiction) => ({
    name: `BETA_CAMPAIGN_${jurisdiction}`,
    ...beta,
    jurisdiction,
  })),
  ...['KZ', 'UA'].map((jurisdiction) => ({ name: `OPTION_C_${jurisdiction}`, ...optionC, jurisdiction })),
];
