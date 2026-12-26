/**
 * ENG-T8 ADR-S-T8-11 (anti-squatting of a seat-capped campaign): who may still take a campaign seat. Pure: the counts are read by
 * `infra/campaign-holds.ts` and the client address is reduced to {@link HoldOrigin} at the edge of the application.
 */

/** Open campaign holds one client address may have (ADR-11 item 5). */
export const CAMPAIGN_IP_HOLD_LIMIT = 2;
/** The same for an address inside `TRUSTED_NAT_CIDRS` (a school or an operator that puts many students behind one address). */
export const CAMPAIGN_TRUSTED_IP_HOLD_LIMIT = 5;
/** A hold signal is deleted this long after its creation (ADR-11 item 5, A1 M-14). */
export const CAMPAIGN_HOLD_SIGNAL_RETENTION_DAYS = 7;
/** Founder default D-1: open unpaid holds above this share of the seat cap raise an alert. An alert only, never a block. */
export const CAMPAIGN_HOLD_PRESSURE_RATIO = 0.25;

/** Where a request comes from, reduced to what the cap needs. `ipRef` null: the address is unknown (private, loopback or absent) and the address cap does not apply. */
export interface HoldOrigin {
  readonly ipRef: string | null;
  readonly trustedNet: boolean;
}

export const UNKNOWN_ORIGIN: HoldOrigin = { ipRef: null, trustedNet: false };

/** What the database says about a buyer asking for a NEW seat of the campaign in force. */
export interface SeatStanding {
  /** The buyer already has a paid or open order carrying this campaign, other than the ones set aside. */
  readonly hasOtherSeat: boolean;
  /** Open orders of this campaign created from the same address. */
  readonly openHoldsFromOrigin: number;
  /** Seats of the campaign held by the buyer's open orders that the new one replaces: they are free again for it. */
  readonly ownReplaceableSeats: number;
}

/** One seat per buyer, and a bounded number of open holds per address. */
export function mayHoldSeat(origin: HoldOrigin, standing: SeatStanding): boolean {
  if (standing.hasOtherSeat) return false;
  if (origin.ipRef === null) return true;
  const limit = origin.trustedNet ? CAMPAIGN_TRUSTED_IP_HOLD_LIMIT : CAMPAIGN_IP_HOLD_LIMIT;
  return standing.openHoldsFromOrigin < limit;
}

/** More than {@link CAMPAIGN_HOLD_PRESSURE_RATIO} of the seats are held by orders nobody has paid yet. */
export const holdPressureHigh = (openHolds: number, seatCap: number): boolean =>
  openHolds > seatCap * CAMPAIGN_HOLD_PRESSURE_RATIO;
