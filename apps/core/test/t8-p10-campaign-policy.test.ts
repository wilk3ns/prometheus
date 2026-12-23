import { describe, expect, it } from 'vitest';
import { CAMPAIGN_PROPOSABLE_LABEL_KEYS } from '@prometheus/contracts';
import {
  SALE_COPY_KEYS,
  belowFloor,
  campaignWarnings,
  campaignWorstMargin,
  canServe,
  periodEnd,
  validateCampaign,
  type CampaignCandidate,
  type CampaignPolicyContext,
} from '../src/modules/commerce/domain/campaign-policy.js';
import { priceCart } from '../src/modules/commerce/domain/pricing.js';
import { DEFAULT_MARGIN_ASSUMPTIONS, contributionMarginBps } from '../src/modules/commerce/domain/margin.js';
import { TAX_SCENARIOS, tierMultisets } from '../src/modules/commerce/domain/price-policy.js';

/**
 * [ENG-T8 P10][ADR-S-T8-10][guardrails: ENG-T4 Gate 3 margin floor 48.5 % UA / 49.0 % AZ; legal no invented copy] the pure rules of a price campaign: the margin proof over every initial
 * cart of 2..8 applications and three tax scenarios, over the list in force and every scheduled one that can price the window; the window, the overlap, the lead and the copy gate.
 */
const ACTIVE = { T1: 4_900n, T2: 7_200n, T3: 9_500n };
/**
 * A dearer cost model: a 4.75 EUR fixed card fee instead of 0.25. Under the stated assumption no campaign can cross the floor (pinned below: the smallest initial cart is 115 EUR list, so even
 * 90 % off leaves about 11 EUR against a fee under 1 EUR), so the boundary cases inject this one.
 */
const DEAR = { ...DEFAULT_MARGIN_ASSUMPTIONS, cardFeeFixedCents: 475n };
/** A list 4 % under the active one, inside the 25 % step: under DEAR, 90 % off crosses the floor on it and not on ACTIVE. */
const LOWER = { T1: 4_700n, T2: 7_000n, T3: 9_000n };
const NOW = new Date('2027-01-01T00:00:00.000Z');
const at = (iso: string): Date => new Date(iso);

const candidate = (over: Partial<CampaignCandidate> = {}): CampaignCandidate => ({
  catalog: 'OPTION_C_VAT_INCLUSIVE',
  percent: 20,
  startsAt: at('2027-03-01T00:00:00.000Z'),
  endsAt: at('2027-03-15T00:00:00.000Z'),
  seatCap: 40,
  ...over,
});
const ctx = (over: Partial<CampaignPolicyContext> = {}): CampaignPolicyContext => ({
  activePrices: ACTIVE,
  scheduledPrices: [],
  others: [],
  now: NOW,
  copyKeys: () => true,
  ...over,
});
const violations = (c: Partial<CampaignCandidate>, x: Partial<CampaignPolicyContext> = {}) =>
  validateCampaign(candidate(c), ctx(x)).violations;

/** The largest percent the floor allows over a list: the boundary every margin case below is built from. */
const lastAllowed = (prices: typeof ACTIVE): number => {
  for (let pct = 90; pct >= 1; pct -= 1)
    if (!belowFloor(campaignWorstMargin(pct, [prices], DEAR))) return pct;
  return 0;
};

describe('[T8-P10][ENG-T4-GATE3] the campaign margin proof', () => {
  it('the worst headroom is the minimum over every initial cart of 2..8 applications, no code, in the three tax scenarios (recomputed here independently)', () => {
    let worst = Number.POSITIVE_INFINITY;
    for (const basket of tierMultisets(2, 8))
      for (const s of TAX_SCENARIOS) {
        const r = priceCart({
          catalog: 'OPTION_C_VAT_INCLUSIVE',
          prices: ACTIVE,
          lines: basket.map((tier, i) => ({ programId: `p${String(i)}`, admissionSeason: 'S', tier })),
          applicantId: 'a',
          isAddOn: false,
          campaign: { id: 'c', pct: 20 },
          promo: undefined,
          promoUnknown: false,
          credits: [],
          tax: s.tax,
        });
        if (!r.ok) continue;
        const bps = contributionMarginBps(r.priced.totals, false);
        if (bps !== null) worst = Math.min(worst, Number(bps - s.floor));
      }
    const m = campaignWorstMargin(20, [ACTIVE]);
    expect(m).not.toBeNull();
    expect(Number((m?.bps ?? 0n) - (m?.floorBps ?? 0n))).toBe(worst);
    expect(m?.basket.length).toBeGreaterThanOrEqual(2);
    expect(m?.scenario).not.toContain('add-on');
    expect(m?.scenario).not.toContain('code');
  });

  it('the boundary: the last percent the floor allows passes; one more is MARGIN_FLOOR (control: the same candidate differs in nothing but the percent)', () => {
    const max = lastAllowed(LOWER);
    expect(max).toBeGreaterThan(0);
    expect(max).toBeLessThan(90);
    expect(violations({ percent: max }, { activePrices: LOWER, margin: DEAR })).toEqual([]);
    expect(violations({ percent: max + 1 }, { activePrices: LOWER, margin: DEAR })).toEqual(['MARGIN_FLOOR']);
  });

  it('[finding] under the present margin formula no percent 1..90 over the cheapest in-bounds lists crosses the floor; this pins it so a change of the cost model is seen', () => {
    for (const prices of [ACTIVE, { T1: 2_000n, T2: 2_100n, T3: 5_800n }])
      for (const percent of [1, 30, 60, 90])
        expect(
          belowFloor(campaignWorstMargin(percent, [prices])),
          `${String(prices.T1)} ${String(percent)}`,
        ).toBe(false);
  });

  it('every scheduled list that takes effect before the window ends is proven with the active one; one that takes effect at or after the end is not', () => {
    const percent = lastAllowed(LOWER) + 1;
    expect(belowFloor(campaignWorstMargin(percent, [ACTIVE], DEAR))).toBe(false);
    expect(belowFloor(campaignWorstMargin(percent, [LOWER], DEAR))).toBe(true);
    const list = (effectiveFrom: string) => ({
      margin: DEAR,
      scheduledPrices: [{ prices: LOWER, effectiveFrom: at(effectiveFrom) }],
    });
    expect(violations({ percent }, list('2027-03-10T00:00:00.000Z'))).toEqual(['MARGIN_FLOOR']);
    // before the window starts it still prices the window
    expect(violations({ percent }, list('2027-02-01T00:00:00.000Z'))).toEqual(['MARGIN_FLOOR']);
    // FAILING CONTROLS: at the end of the window, and after it, the list never prices this campaign
    expect(violations({ percent }, list('2027-03-15T00:00:00.000Z'))).toEqual([]);
    expect(violations({ percent }, list('2027-04-01T00:00:00.000Z'))).toEqual([]);
    // an open-ended campaign is priced by every scheduled list
    expect(violations({ percent, endsAt: null }, list('2029-01-01T00:00:00.000Z'))).toEqual(['MARGIN_FLOOR']);
    // a past scheduled list was superseded: only the active one stands for it
    expect(violations({ percent }, list('2026-12-01T00:00:00.000Z'))).toEqual([]);
  });

  it('canServe and periodEnd: an end at the instant a list takes effect is not overlapped; the manual end wins when earlier', () => {
    const end = at('2027-03-15T00:00:00.000Z');
    expect(canServe(at('2027-03-14T23:59:59.999Z'), end)).toBe(true);
    expect(canServe(end, end)).toBe(false);
    expect(canServe(end, null)).toBe(true);
    expect(periodEnd({ endsAt: end, endedAt: at('2027-03-02T00:00:00.000Z') })).toEqual(
      at('2027-03-02T00:00:00.000Z'),
    );
    expect(periodEnd({ endsAt: null, endedAt: null })).toBeNull();
  });
});

describe('[T8-P10][ADR-S-T8-10] window, overlap, lead, terms and copy', () => {
  it('each rule names its own violation', () => {
    expect(violations({ catalog: 'BETA_PRE_VAT' })).toEqual(['BETA_TERMS_FIXED']);
    expect(violations({ percent: 0 })).toEqual(['PCT_OUT_OF_RANGE']);
    expect(violations({ percent: 91 })).toEqual(['PCT_OUT_OF_RANGE']);
    expect(violations({ endsAt: null, seatCap: null })).toEqual(['WINDOW_REQUIRED']);
    expect(violations({ endsAt: at('2027-03-01T00:00:00.000Z') })).toContain('WINDOW_ORDER');
    expect(violations({ startsAt: NOW })).toEqual(['EFFECTIVE_TOO_SOON']);
    expect(violations({ startsAt: at('2027-01-01T00:00:00.001Z') })).toEqual([]);
  });

  it('OVERLAP: any shared instant with a scheduled or ended campaign; periods that only touch do not overlap', () => {
    const other = (from: string, to: string | null, ended: string | null = null) => ({
      others: [
        {
          startsAt: at(from),
          endsAt: to === null ? null : at(to),
          endedAt: ended === null ? null : at(ended),
        },
      ],
    });
    expect(violations({}, other('2027-03-10T00:00:00.000Z', '2027-03-20T00:00:00.000Z'))).toEqual([
      'OVERLAP',
    ]);
    expect(violations({}, other('2027-02-01T00:00:00.000Z', null))).toEqual(['OVERLAP']);
    expect(
      violations({ endsAt: null }, other('2027-05-01T00:00:00.000Z', '2027-05-02T00:00:00.000Z')),
    ).toEqual(['OVERLAP']);
    expect(violations({}, other('2027-03-15T00:00:00.000Z', null))).toEqual([]);
    expect(violations({}, other('2027-02-01T00:00:00.000Z', '2027-03-01T00:00:00.000Z'))).toEqual([]);
    // a campaign ended by hand before the candidate starts no longer occupies the rest of its window
    expect(
      violations(
        {},
        other('2027-02-01T00:00:00.000Z', '2027-06-01T00:00:00.000Z', '2027-02-10T00:00:00.000Z'),
      ),
    ).toEqual([]);
  });

  it('[guardrail: no invented copy] a campaign.sale label is not ready until all three sale keys exist; the Founding Beta label needs none', () => {
    const ready = (labelKey: CampaignCandidate['labelKey'], have: readonly string[]) =>
      validateCampaign(
        candidate(labelKey === undefined ? {} : { labelKey }),
        ctx({ copyKeys: (k) => have.includes(k) }),
      ).copyReady;
    expect(ready('campaign.sale', SALE_COPY_KEYS)).toBe(true);
    for (const missing of SALE_COPY_KEYS)
      expect(
        ready(
          'campaign.sale',
          SALE_COPY_KEYS.filter((k) => k !== missing),
        ),
        missing,
      ).toBe(false);
    expect(ready('campaign.founding_beta', [])).toBe(true);
    expect(ready(undefined, [])).toBe(true);
  });

  it("[T8-P12] the Founding Beta label is BETA_TERMS_FIXED at any terms, the seed's own included, and no margin is proven for it; the sale label is not", () => {
    for (const terms of [{ percent: 10 }, { percent: 20 }, { percent: 30, seatCap: 50 }]) {
      const beta = validateCampaign(candidate({ ...terms, labelKey: 'campaign.founding_beta' }), ctx());
      expect(beta.violations).toEqual(['BETA_TERMS_FIXED']);
      expect(beta.worstMargin).toBeNull();
      expect(violations({ ...terms, labelKey: 'campaign.sale' })).toEqual([]);
    }
    expect(CAMPAIGN_PROPOSABLE_LABEL_KEYS).toEqual(['campaign.sale']);
  });

  it('warnings never block: outside 15..50 %, longer than 60 days without a seat cap, and worse than the bundle discount', () => {
    const w = (percent: number, days: number, seatCap: number | null = 10) =>
      campaignWarnings({
        percent,
        seatCap,
        startsAt: at('2027-03-01T00:00:00.000Z'),
        endsAt: new Date(at('2027-03-01T00:00:00.000Z').getTime() + days * 86_400_000),
      });
    expect(w(20, 10)).toEqual([]);
    expect(w(15, 10)).toEqual([]);
    expect(w(14, 10)).toEqual(['PCT_OUTSIDE_15_50', 'WORSE_THAN_BUNDLE']);
    expect(w(51, 10)).toEqual(['PCT_OUTSIDE_15_50']);
    expect(w(20, 61, null)).toEqual(['WINDOW_OVER_60_DAYS_NO_SEAT_CAP']);
    expect(w(20, 60, null)).toEqual([]);
    expect(w(20, 61, 10)).toEqual([]);
  });
});
