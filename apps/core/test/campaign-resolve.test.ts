import { describe, expect, it } from 'vitest';
import {
  priceFromState,
  type PricingContext,
  type PricingState,
} from '../src/modules/commerce/domain/cart-pricing.js';
import { FOUNDING_BETA_SEED } from './fixtures/campaign-seed.js';
import {
  hasFreeSeat,
  resolveCampaign,
  type CampaignContext,
} from '../src/modules/commerce/domain/campaign.js';

/** [ADR-S-T7-23b 2.1][finance/02 3.2: Founding Beta strictly the first 50 students] the single eligibility function; every rule has its failing control. */
const ctx = (over: Partial<CampaignContext> = {}): CampaignContext => ({
  catalog: 'BETA_PRE_VAT',
  isAddOn: false,
  orderKind: 'CART',
  campaignsEnabled: true,
  seatsTaken: 0,
  buyerMayHoldSeat: true,
  ...over,
});

describe('[ADR-S-T7-23b] resolveCampaign', () => {
  it('an initial cart on the campaign catalogue with a free seat takes the campaign terms', () => {
    expect(resolveCampaign(FOUNDING_BETA_SEED, ctx())).toEqual({ id: FOUNDING_BETA_SEED.id, pct: 30 });
    expect(resolveCampaign(FOUNDING_BETA_SEED, ctx({ seatsTaken: 49 }))).not.toBeNull();
  });

  it.each([
    ['no campaign in force', null, ctx()],
    ['the kill switch is off', FOUNDING_BETA_SEED, ctx({ campaignsEnabled: false })],
    ['an add-on order', FOUNDING_BETA_SEED, ctx({ isAddOn: true })],
    ['a swap delta', FOUNDING_BETA_SEED, ctx({ orderKind: 'SWAP_DELTA' })],
    ['the other catalogue', FOUNDING_BETA_SEED, ctx({ catalog: 'OPTION_C_VAT_INCLUSIVE' })],
    ['every seat taken (50 of 50)', FOUNDING_BETA_SEED, ctx({ seatsTaken: 50 })],
    ['more seats than the cap', FOUNDING_BETA_SEED, ctx({ seatsTaken: 51 })],
  ])('CONTROL: %s -> no campaign', (_n, active, c) => {
    expect(resolveCampaign(active, c)).toBeNull();
  });

  it.each([0, 91, 1.5, -5, Number.NaN, Number.POSITIVE_INFINITY])(
    '[review F-2] CONTROL: a campaign percent of %s is outside the whole 1..90 and never prices',
    (pct) => {
      expect(resolveCampaign({ ...FOUNDING_BETA_SEED, pct }, ctx())).toBeNull();
    },
  );

  it.each([1, 30, 90])('[review F-2] the ends of the range price: %s %%', (pct) => {
    expect(resolveCampaign({ ...FOUNDING_BETA_SEED, pct }, ctx())).toEqual({
      id: FOUNDING_BETA_SEED.id,
      pct,
    });
  });

  it('an uncapped campaign never runs out of seats; a capped one runs out exactly at its cap', () => {
    expect(hasFreeSeat({ ...FOUNDING_BETA_SEED, seatCap: null }, 10_000)).toBe(true);
    expect(hasFreeSeat({ ...FOUNDING_BETA_SEED, seatCap: 3 }, 2)).toBe(true);
    expect(hasFreeSeat({ ...FOUNDING_BETA_SEED, seatCap: 3 }, 3)).toBe(false);
  });
});

/** [ADR-S-T7-23b] the cart assembly feeds `resolveCampaign` from the state it was read with: the same seat rule, kill switch and add-on rule reach the priced order. */
const entry = (id: string, tier: 'T2' | 'T3') =>
  [
    `${id}|2027-FALL`,
    {
      programId: id,
      admissionSeason: '2027-FALL',
      programSeasonSpecId: `s-${id}`,
      programName: id,
      universityName: 'U',
      officialPortalFeeEurCents: null,
      baselineFacts: { tuitionAnnualEur: 4000, instructionLanguage: 'en', specVersion: 1 },
      wikiStatus: 'ACTIVE',
      verificationDepth: 'BASELINE',
      countryIso2: 'PL',
      degreeLevel: 'BACHELOR',
      appWindowCloseAt: new Date('2027-07-15T00:00:00Z'),
      pricingTier: tier,
    },
  ] as const;
const cartState = (seatsTaken: number): PricingState => ({
  priceSetId: '00000000-0000-7000-8000-0000000000aa',
  entries: new Map([entry('p', 'T3'), entry('q', 'T2')]),
  prices: { T1: 4500n, T2: 6500n, T3: 8500n },
  promo: undefined,
  promoUnknown: false,
  campaign: { active: FOUNDING_BETA_SEED, seatsTaken },
  buyerMayHoldSeat: true,
  credits: [],
  eligibility: { profileVersion: 1, matched: new Set(['p|2027-FALL', 'q|2027-FALL']) },
});
const cartCtx = (over: Partial<PricingContext> = {}): PricingContext => ({
  applicantId: 'a',
  isAddOn: false,
  residenceCountry: 'AZ',
  nowUtc: new Date('2026-12-01T00:00:00Z'),
  catalog: 'BETA_PRE_VAT',
  azVatRegime: 'PRE_STS_BETA',
  campaignsEnabled: true,
  vatTin: {},
  ...over,
});
const items = [
  { program_id: 'p', admission_season: '2027-FALL' },
  { program_id: 'q', admission_season: '2027-FALL' },
];

describe('[ADR-S-T7-23b] priceFromState resolves the campaign per order', () => {
  const run = (seats: number, ctxOver: Partial<PricingContext> = {}) =>
    priceFromState(items, null, cartState(seats), cartCtx(ctxOver));

  it('a free seat: 30 % off 85 + 65 EUR, the campaign is on the priced order and on the display terms', () => {
    const r = run(49);
    expect(r.ok && r.cart.priced.campaign).toEqual({ id: FOUNDING_BETA_SEED.id, pct: 30 });
    expect(r.ok && r.cart.appliedCampaign).toBe(FOUNDING_BETA_SEED);
    expect(r.ok && r.cart.priced.totals.tier1Discount).toBe(2550n + 1950n);
    expect(r.ok && r.cart.priced.tier1Kind).toBe('CAMPAIGN');
  });

  it.each([
    ['all 50 seats taken', 50, {}],
    ['the kill switch off', 0, { campaignsEnabled: false }],
    ['an add-on buyer', 0, { isAddOn: true }],
    [
      'the other catalogue',
      0,
      { catalog: 'OPTION_C_VAT_INCLUSIVE' as const, azVatRegime: 'POST_STS_INCLUSIVE' as const },
    ],
  ])('CONTROL: %s -> no campaign on the order', (_n, seats, over) => {
    const r = run(seats, over);
    expect(r.ok && r.cart.priced.campaign).toBeNull();
    expect(r.ok && r.cart.appliedCampaign).toBeNull();
    expect(r.ok && r.cart.priced.tier1Kind).not.toBe('CAMPAIGN');
  });
});
