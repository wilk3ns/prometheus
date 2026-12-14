import type { OrderCampaign, PublicCampaign } from '@prometheus/contracts';
import type { ActiveCampaign } from '../domain/campaign.js';

/** What a visitor or student may see of a campaign (ADR-S-T7-23b): code, label key, percent, end and whether places are limited. Never an id, a seat count or a "was" price. */
export function publicCampaignView(c: ActiveCampaign): PublicCampaign {
  return {
    code: c.code,
    label_key: c.labelKey,
    percent: c.pct,
    ends_at: c.endsAt === null ? null : c.endsAt.toISOString(),
    seat_limited: c.seatCap !== null,
  };
}

/** The frozen terms an order was priced under. */
export function orderCampaignView(c: ActiveCampaign): OrderCampaign {
  const { code, label_key, percent } = publicCampaignView(c);
  return { code, label_key, percent };
}
