import { describe, expect, it } from 'vitest';
import { FOUNDING_BETA_SEED } from './fixtures/campaign-seed.js';
import {
  PublicQuoteService,
  type PublicPricingPort,
} from '../src/modules/commerce/app/public-quote-service.js';

/** [review F-3][ADR-S-T7-23b][finance/02 3.2] the anonymous price card resolves the campaign exactly as the cart does: seats, kill switch, catalogue; and shows no id and no seat count. */
const port = (seatsTaken: number): PublicPricingPort => ({
  priceList: () =>
    Promise.resolve({
      priceSetId: '00000000-0000-7000-8000-0000000000aa',
      prices: { T1: 4500n, T2: 6500n, T3: 8500n },
      secondsToNextChange: null,
    }),
  campaignStanding: () => Promise.resolve({ active: FOUNDING_BETA_SEED, seatsTaken }),
});
const service = (
  seatsTaken: number,
  campaignsEnabled = true,
  catalog: 'BETA_PRE_VAT' | 'OPTION_C_VAT_INCLUSIVE' = 'BETA_PRE_VAT',
) =>
  new PublicQuoteService({
    pricing: port(seatsTaken),
    config: {
      catalog,
      azVatRegime: catalog === 'BETA_PRE_VAT' ? 'PRE_STS_BETA' : 'POST_STS_INCLUSIVE',
      campaignsEnabled,
      vatTin: {},
      seasonCode: '2027-FALL',
    },
  });
const quote = (s: PublicQuoteService) => s.quote({ tiers: 'T2,T3' });

describe('[review F-3] PublicQuoteService campaign wiring', () => {
  it('seat 49 of 50: 30 % off, the campaign view carries code, label, percent, end and seat_limited only', async () => {
    const { quote: q } = await quote(service(49));
    expect(q.tier1_kind).toBe('CAMPAIGN');
    expect(q).not.toHaveProperty('founding_beta_applied');
    expect(q.tier1_discount_eur_cents).toBe(1950 + 2550);
    expect(q.campaign).toEqual({
      code: 'FOUNDING_BETA',
      label_key: 'campaign.founding_beta',
      percent: 30,
      ends_at: null,
      seat_limited: true,
    });
    expect(JSON.stringify(q)).not.toContain(FOUNDING_BETA_SEED.id);
  });

  it.each([
    ['seat 50 of 50', service(50)],
    ['kill switch off', service(0, false)],
    ['the other catalogue', service(0, true, 'OPTION_C_VAT_INCLUSIVE')],
  ])('CONTROL: %s -> no campaign, no 30 %% on the card', async (_n, s) => {
    const { quote: q } = await quote(s);
    expect(q.campaign).toBeNull();
    expect(q).not.toHaveProperty('founding_beta_applied');
    expect(q.tier1_kind).not.toBe('CAMPAIGN');
    expect(q.tier1_discount_eur_cents).toBe(0);
  });
});
