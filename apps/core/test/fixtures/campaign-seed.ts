import type { ActiveCampaign } from '../../src/modules/commerce/domain/campaign.js';

/**
 * The Founding Beta as migration 0032 seeds it (finance/02 section 3.2): the unit tests' campaign. An integration test (`t7-mr-campaign-down.it.ts`) reads the database row and asserts it equals this
 * object, so a change of the seed in one place only is caught.
 */
export const FOUNDING_BETA_SEED_ID = '5eed0000-0000-4000-8000-00000000be7a';
export const FOUNDING_BETA_SEED: ActiveCampaign = {
  id: FOUNDING_BETA_SEED_ID,
  pct: 30,
  code: 'FOUNDING_BETA',
  labelKey: 'campaign.founding_beta',
  catalog: 'BETA_PRE_VAT',
  seatCap: 50,
  endsAt: null,
};
