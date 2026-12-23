import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { resolveCampaign } from '../src/modules/commerce/domain/campaign.js';
import { FOUNDING_BETA_SEED } from './fixtures/campaign-seed.js';
import { priceCart, pricedView } from '../src/modules/commerce/domain/pricing.js';
import { parityForm } from './fixtures/price-parity-normal.js';
import { PRICES, SCENARIOS, cartMultisets, type ParityScenario } from './fixtures/price-parity-scenarios.js';

/**
 * [ADR-S-T7-23b R0][finance/02 §3.2 Founding Beta: 30 % off the pre-VAT list, strictly the first 50 paid students; Zero stacking] the golden of the pricing waterfall: 3,387 priced carts
 * (every multiset of 2..8 tiers, add-on singles, the kill switch, 49 and 50 seats, credits, the VAT jurisdictions), generated from the code BEFORE the campaign refactor. The refactor must
 * leave every one of them byte-identical in money, tax state and promo outcome (`parityForm` hides only the two identifiers the rename changes).
 */
interface GoldenRow {
  readonly scenario: string;
  readonly tiers: string;
  readonly sha256?: string;
  readonly gross?: string;
  readonly tier1Discount?: string;
  readonly error?: string;
}
const golden = JSON.parse(
  readFileSync(new URL('./fixtures/price-parity-golden.json', import.meta.url), 'utf8'),
) as { generated_from_commit: string; rows: GoldenRow[] };

function priced(s: ParityScenario, ts: readonly string[], pctOverride?: number) {
  const r = priceCart({
    catalog: s.catalog,
    prices: PRICES[s.catalog],
    lines: ts.map((tier, i) => ({
      programId: `p${i}`,
      admissionSeason: '2027-FALL',
      tier: tier as 'T1' | 'T2' | 'T3',
    })),
    applicantId: 'a',
    isAddOn: s.isAddOn,
    campaign: resolveCampaign(
      pctOverride === undefined ? FOUNDING_BETA_SEED : { ...FOUNDING_BETA_SEED, pct: pctOverride },
      {
        catalog: s.catalog,
        isAddOn: s.isAddOn,
        orderKind: 'CART',
        campaignsEnabled: s.campaignEnabled,
        seatsTaken: s.paidSeats,
        buyerMayHoldSeat: true,
      },
    ),
    promo: s.promo
      ? { code: 'PEER-X', kind: 'PEER_REFERRAL', active: true, ownerApplicantId: null }
      : undefined,
    promoUnknown: false,
    credits: s.credits,
    tax: {
      jurisdiction: s.jurisdiction,
      azVatRegime: s.catalog === 'BETA_PRE_VAT' ? 'PRE_STS_BETA' : 'POST_STS_INCLUSIVE',
      vatTin: {},
    },
  });
  return parityForm(
    r.ok
      ? { view: pricedView(r.priced), approxAzn: r.priced.totals.approxAzn.toString() }
      : { error: r.error },
  );
}

const rowsOf = (s: ParityScenario) => golden.rows.filter((r) => r.scenario === s.name);

describe('[ADR-S-T7-23b R0] price-parity golden', () => {
  it('names the commit it was generated from and covers every scenario of the table, each cart once', () => {
    expect(golden.generated_from_commit).toMatch(/^[0-9a-f]{40}$/);
    for (const s of SCENARIOS) {
      expect(
        rowsOf(s).map((r) => r.tiers),
        s.name,
      ).toEqual(cartMultisets(s.singles).map((ts) => ts.join(',')));
    }
    expect(golden.rows).toHaveLength(SCENARIOS.reduce((n, s) => n + rowsOf(s).length, 0));
  });

  it.each(SCENARIOS.map((s) => [s.name, s] as const))(
    '%s: every cart prices exactly as the golden says',
    (_n, s) => {
      for (const row of rowsOf(s)) {
        const { scenario: _scenario, tiers, ...expected } = row;
        expect(priced(s, tiers.split(',')), `${s.name} ${tiers}`).toEqual(expected);
      }
    },
  );

  it('CONTROL: the golden can tell scenarios apart (49 seats still discounts, 50 does not; a promo is blocked only while the campaign applies)', () => {
    const at = (name: string, tiers: string) =>
      rowsOf(SCENARIOS.find((s) => s.name === name) as ParityScenario).find((r) => r.tiers === tiers);
    expect(at('BETA_SEAT_49', 'T2,T3')?.tier1Discount).not.toBe('0');
    expect(at('BETA_SEATS_FULL', 'T2,T3')?.tier1Discount).toBe('0');
    expect(at('BETA_CAMPAIGN', 'T2,T3')?.sha256).not.toBe(at('BETA_DISABLED', 'T2,T3')?.sha256);
    expect(at('BETA_CAMPAIGN_PROMO', 'T2,T3')?.sha256).not.toBe(at('BETA_SEATS_FULL_PROMO', 'T2,T3')?.sha256);
  });

  it('CONTROL [R1 exit]: campaign terms of 29 % instead of 30 % fail the golden on exactly the carts the campaign touches and on no other', () => {
    let touched = 0;
    for (const s of SCENARIOS) {
      const applies =
        resolveCampaign(FOUNDING_BETA_SEED, {
          catalog: s.catalog,
          isAddOn: s.isAddOn,
          orderKind: 'CART',
          campaignsEnabled: s.campaignEnabled,
          seatsTaken: s.paidSeats,
          buyerMayHoldSeat: true,
        }) !== null;
      for (const row of rowsOf(s)) {
        const { scenario: _scenario, tiers, ...expected } = row;
        const matches = JSON.stringify(priced(s, tiers.split(','), 29)) === JSON.stringify(expected);
        const priceable = row.error === undefined;
        expect(matches, `${s.name} ${tiers}`).toBe(!(applies && priceable));
        if (applies && priceable) touched += 1;
      }
    }
    expect(touched).toBeGreaterThan(0);
  });

  it('CONTROL: a different scenario does not satisfy a row (the comparison is not vacuous)', () => {
    const s49 = SCENARIOS.find((s) => s.name === 'BETA_SEAT_49') as ParityScenario;
    const full = SCENARIOS.find((s) => s.name === 'BETA_SEATS_FULL') as ParityScenario;
    const {
      scenario: _x,
      tiers: _t,
      ...golden49
    } = rowsOf(s49).find((r) => r.tiers === 'T2,T3') as GoldenRow;
    expect(priced(full, ['T2', 'T3'])).not.toEqual(golden49);
  });
});
