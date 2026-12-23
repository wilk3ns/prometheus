import { sql } from 'kysely';
import { resolveCampaign, type CampaignContext } from '../domain/campaign.js';
import { lockCampaignIn } from './campaign-lock.js';
import { loadActiveCampaign } from './commerce-reads.js';
import type { Trx } from './commerce-runner.js';

/**
 * ADR-S-T7-23b section 2.2: the ONE seat rule is `commerce.campaign_seats_taken()` (paid or open orders carrying the campaign). The writers that can take a seat serialise on a LEAF advisory lock of the campaign:
 * order-create (an initial cart while seats remain) and the late payment of a CANCELLED campaign order (which re-acquires its seat); the lock itself is `campaign-lock.ts`. L0 (the global COMMERCE mutex) already serialises these transactions today; this lock keeps the seat count exact if L0 is ever narrowed.
 */

/**
 * Order-create: returns the campaign whose seat lock it took (null: none), which the pricing that follows must agree with (`kysely-order-store.ts`, ENG-T8 ADR-S-T8-10).
 * When the campaign in force would apply to this order but for its seats (right catalogue, switch on, an initial cart), take the lock whatever an unlocked read of the seats says; the pricing that
 * follows reads the count under it. A seat released between an unlocked "full" read and the pricing therefore can never be taken by two creates (review M-1); the cost is that a sold-out campaign still
 * serialises initial-order creation, which L0 does already.
 */
export async function lockCampaignIfApplicable(
  trx: Trx,
  ctx: Omit<CampaignContext, 'seatsTaken'>,
): Promise<string | null> {
  const active = await loadActiveCampaign(trx);
  if (active === null) return null;
  // seats are deliberately not asked: 0 is "a seat is free"
  if (resolveCampaign(active, { ...ctx, seatsTaken: 0 }) === null) return null;
  await lockCampaignIn(trx, active.id);
  return active.id;
}

/**
 * Rule 12 and ENG-T8 A1 S-1 (late payment on a CANCELLED order): whether the order's campaign price can still be honoured. True for an order with no campaign. Otherwise the lock is taken and the
 * campaign must still be running (not ended by hand, its window not over) with a seat free (the cancelled order itself holds none, so it never counts against itself). The caller holds the lock
 * until its transaction ends, so the seat it sees free is the seat the payment takes, and an End waits for it.
 */
export async function lateSeatPossibleIn(trx: Trx, campaignId: string | null): Promise<boolean> {
  if (campaignId === null) return true;
  await lockCampaignIn(trx, campaignId);
  const r = await sql<{ over: boolean; seat_cap: number | null; taken: number }>`
    SELECT (c.ended_at IS NOT NULL OR (c.ends_at IS NOT NULL AND c.ends_at <= pg_catalog.clock_timestamp())) AS over,
           c.seat_cap, commerce.campaign_seats_taken(c.id) AS taken
      FROM commerce.price_campaign c WHERE c.id = ${campaignId}::uuid`.execute(trx);
  const row = r.rows[0];
  if (row === undefined || row.over) return false;
  return row.seat_cap === null || row.taken < row.seat_cap;
}
