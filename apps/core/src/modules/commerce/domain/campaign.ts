import type { CampaignLabelKey, PricingCatalog } from '@prometheus/contracts';

/**
 * ADR-S-T7-23b section 2.1: the ONE place that decides whether a price campaign applies to an order. The waterfall (`pricing.ts`) knows only the terms it is handed; the catalogue rule, the
 * initial-order rule, the kill switch and the seat cap live here, so a second campaign is data, never a second code path. Pure: no I/O, no clock.
 */

/** The campaign the waterfall discounts by: its id (bound into the priced hash and the PaymentIntent metadata) and a whole percent 1..90. */
export interface CampaignTerms {
  readonly id: string;
  readonly pct: number;
}

/** A campaign in force now, as the database (R2) or the temporary in-code seed (R1) states it. */
export interface ActiveCampaign extends CampaignTerms {
  readonly code: string;
  readonly labelKey: CampaignLabelKey;
  readonly catalog: PricingCatalog;
  /** Null: not seat-limited. Otherwise the most seats (paid or open orders) the campaign may hold. */
  readonly seatCap: number | null;
  readonly endsAt: Date | null;
}

/** The first campaign: the Founding Beta, 30 % off the pre-VAT list for the first 50 students (finance/02 section 3.2). Its id is fixed so the seed row of migration 0032 and the R1 in-code seed agree. */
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

/** What a pricing read hands the pure layer: the campaign in force (null: none) and the seats it holds now. */
export interface CampaignStanding {
  readonly active: ActiveCampaign | null;
  readonly seatsTaken: number;
}

export interface CampaignContext {
  readonly catalog: PricingCatalog;
  /** An add-on order (the buyer is already an applicant) never takes a campaign. */
  readonly isAddOn: boolean;
  readonly orderKind: 'CART' | 'SWAP_DELTA';
  /** `CAMPAIGNS_ENABLED`: the operator's kill switch. */
  readonly campaignsEnabled: boolean;
  /** Seats held now: paid orders plus open ones (`campaign_seats_taken`). */
  readonly seatsTaken: number;
}

/** True when a seat-capped campaign still has a seat. An uncapped campaign always does. */
export const hasFreeSeat = (active: ActiveCampaign, seatsTaken: number): boolean =>
  active.seatCap === null || seatsTaken < active.seatCap;

/** The terms the waterfall discounts by, or null when the order does not take the campaign. */
export function resolveCampaign(active: ActiveCampaign | null, ctx: CampaignContext): CampaignTerms | null {
  if (active === null || !ctx.campaignsEnabled) return null;
  if (ctx.orderKind !== 'CART' || ctx.isAddOn) return null;
  if (active.catalog !== ctx.catalog) return null;
  if (!hasFreeSeat(active, ctx.seatsTaken)) return null;
  return { id: active.id, pct: active.pct };
}
