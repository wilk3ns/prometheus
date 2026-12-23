import {
  CAMPAIGN_PCT_MAX,
  CAMPAIGN_PCT_MIN,
  type CampaignLabelKey,
  type PricingCatalog,
} from '@prometheus/contracts';

/**
 * ADR-S-T7-23b section 2.1: the ONE place that decides whether a price campaign applies to an order. The waterfall (`pricing.ts`) knows only the terms it is handed; the catalogue rule, the
 * initial-order rule, the kill switch and the seat cap live here, so a second campaign is data, never a second code path. Pure: no I/O, no clock.
 */

/** The campaign the waterfall discounts by: its id (bound into the priced hash and the PaymentIntent metadata) and a whole percent 1..90. */
export interface CampaignTerms {
  readonly id: string;
  readonly pct: number;
}

/** The hard range of a campaign percent: a whole number 1..90 (founder decision 2026-12-16). The database CHECK is the authority; this is the second layer at the money boundary. */
export const isValidCampaignPct = (pct: number): boolean =>
  Number.isInteger(pct) && pct >= CAMPAIGN_PCT_MIN && pct <= CAMPAIGN_PCT_MAX;

/**
 * Terms of a campaign that does NOT price an order: the margin proof (`campaign-policy.ts`) asks "what would a cart cost at this percent" before a campaign exists or applies. It is the only
 * caller (a fitness test pins that), and the id is never stored or hashed into an order.
 */
export const proofCampaignTerms = (pct: number): CampaignTerms => ({ id: 'proof', pct });

/** A campaign in force now, as `commerce.active_campaign()` states it. */
export interface ActiveCampaign extends CampaignTerms {
  readonly code: string;
  readonly labelKey: CampaignLabelKey;
  readonly catalog: PricingCatalog;
  /** Null: not seat-limited. Otherwise the most seats (paid or open orders) the campaign may hold. */
  readonly seatCap: number | null;
  readonly endsAt: Date | null;
}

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
  /** False: this buyer may not take another seat (`campaign-hold.ts`: one seat per buyer, a bounded number of holds per address). */
  readonly buyerMayHoldSeat: boolean;
}

/** True when a seat-capped campaign still has a seat. An uncapped campaign always does. */
export const hasFreeSeat = (active: ActiveCampaign, seatsTaken: number): boolean =>
  active.seatCap === null || seatsTaken < active.seatCap;

/** The terms the waterfall discounts by, or null when the order does not take the campaign. */
export function resolveCampaign(active: ActiveCampaign | null, ctx: CampaignContext): CampaignTerms | null {
  if (active === null || !ctx.campaignsEnabled) return null;
  if (ctx.orderKind !== 'CART' || ctx.isAddOn) return null;
  if (active.catalog !== ctx.catalog) return null;
  if (!hasFreeSeat(active, ctx.seatsTaken) || !ctx.buyerMayHoldSeat) return null;
  // a row outside the hard range never prices: no discount is the safe side of a bad percent
  if (!isValidCampaignPct(active.pct)) return null;
  return { id: active.id, pct: active.pct };
}
