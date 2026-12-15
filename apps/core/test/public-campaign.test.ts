import { PublicCampaignResponse } from '@prometheus/contracts';
import { describe, expect, it } from 'vitest';
import { FOUNDING_BETA_SEED } from './fixtures/campaign-seed.js';
import type { ActiveCampaign } from '../src/modules/commerce/domain/campaign.js';
import {
  PublicQuoteService,
  type PublicPricingPort,
} from '../src/modules/commerce/app/public-quote-service.js';

/** [ADR-S-T7-23b R4][finance/02 3.2] `GET /public/campaign`: the landing card reads the campaign a first order would get, resolved exactly as a quote resolves it, with no id and no seat count, and a cache lifetime that stops at the campaign's end. */
const NOW = new Date('2027-01-10T12:00:00.000Z');
const service = (
  active: ActiveCampaign | null,
  seatsTaken: number,
  over: { campaignsEnabled?: boolean; catalog?: 'BETA_PRE_VAT' | 'OPTION_C_VAT_INCLUSIVE' } = {},
) => {
  const pricing: PublicPricingPort = {
    priceList: () => Promise.reject(new Error('the campaign read needs no price list')),
    campaignStanding: () => Promise.resolve({ active, seatsTaken }),
  };
  return new PublicQuoteService({
    pricing,
    now: () => NOW,
    config: {
      catalog: over.catalog ?? 'BETA_PRE_VAT',
      azVatRegime: 'PRE_STS_BETA',
      campaignsEnabled: over.campaignsEnabled ?? true,
      vatTin: {},
      seasonCode: '2027-FALL',
    },
  });
};

describe('[ADR-S-T7-23b R4] PublicQuoteService.campaign', () => {
  it('seat 49 of 50: the campaign view carries code, label, percent, end and seat_limited and NOTHING else (no id, no seat count, no catalogue)', async () => {
    const { campaign, maxAgeSeconds } = await service(FOUNDING_BETA_SEED, 49).campaign();
    expect(campaign).toEqual({
      code: 'FOUNDING_BETA',
      label_key: 'campaign.founding_beta',
      percent: 30,
      ends_at: null,
      seat_limited: true,
    });
    expect(maxAgeSeconds).toBe(60);
    const wire = JSON.stringify(PublicCampaignResponse.parse({ campaign }));
    expect(wire).not.toContain(FOUNDING_BETA_SEED.id);
    expect(wire).not.toMatch(/seat_cap|seats_taken|seats_left|seatsTaken|catalog/);
  });

  it('CONTROLS: a full campaign, the kill switch, another catalogue and no campaign all answer null (never a card the cart would not honour)', async () => {
    expect((await service(FOUNDING_BETA_SEED, 50).campaign()).campaign).toBeNull();
    expect(
      (await service(FOUNDING_BETA_SEED, 0, { campaignsEnabled: false }).campaign()).campaign,
    ).toBeNull();
    expect(
      (await service(FOUNDING_BETA_SEED, 0, { catalog: 'OPTION_C_VAT_INCLUSIVE' }).campaign()).campaign,
    ).toBeNull();
    expect((await service(null, 0).campaign()).campaign).toBeNull();
  });

  it('the cache never outlives the campaign: a minute at most, the seconds left when it ends sooner, 0 once the end passed', async () => {
    const ends = (seconds: number): ActiveCampaign => ({
      ...FOUNDING_BETA_SEED,
      endsAt: new Date(NOW.getTime() + seconds * 1000),
    });
    expect((await service(ends(1000), 0).campaign()).maxAgeSeconds).toBe(60);
    expect((await service(ends(20), 0).campaign()).maxAgeSeconds).toBe(20);
    expect((await service(ends(20.2), 0).campaign()).maxAgeSeconds).toBe(21);
    expect((await service(ends(-5), 0).campaign()).maxAgeSeconds).toBe(0);
  });
});
