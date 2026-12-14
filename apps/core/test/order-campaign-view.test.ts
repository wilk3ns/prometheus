import { describe, expect, it } from 'vitest';
import { orderCampaignView } from '../src/modules/commerce/app/campaign-view.js';

/** [ADR-S-T7-23b R2 / review D-2] an order shows the percent it FROZE at create, never the campaign row's current one. */
describe('orderCampaignView', () => {
  it('carries code, label key and the order frozen percent, nothing else (no id, no seat figure)', () => {
    const v = orderCampaignView({ code: 'FOUNDING_BETA', labelKey: 'campaign.founding_beta', pct: 25 });
    expect(v).toEqual({ code: 'FOUNDING_BETA', label_key: 'campaign.founding_beta', percent: 25 });
  });
});
