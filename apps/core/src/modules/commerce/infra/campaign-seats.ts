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
 * Order-create: when the campaign in force would apply to this order but for its seats (right catalogue, switch on, an initial cart), take the lock whatever an unlocked read of the seats says; the pricing that
 * follows reads the count under it. A seat released between an unlocked "full" read and the pricing therefore can never be taken by two creates (review M-1); the cost is that a sold-out campaign still
 * serialises initial-order creation, which L0 does already.
 */
export async function lockCampaignIfApplicable(
  trx: Trx,
  ctx: Omit<CampaignContext, 'seatsTaken'>,
): Promise<void> {
  const active = await loadActiveCampaign(trx);
  if (active === null) return;
  // seats are deliberately not asked: 0 is "a seat is free"
  if (resolveCampaign(active, { ...ctx, seatsTaken: 0 }) === null) return;
  await lockCampaignIn(trx, active.id);
}

/**
 * Rule 12 (late payment on a CANCELLED order): whether the order's seat can be re-acquired. True for an order with no campaign or a campaign with no cap; otherwise the lock is taken and a seat must be
 * free (the cancelled order itself holds none). The caller holds the lock until its transaction ends, so the seat it sees free is the seat the payment takes.
 */
export async function lateSeatPossibleIn(trx: Trx, campaignId: string | null): Promise<boolean> {
  if (campaignId === null) return true;
  await lockCampaignIn(trx, campaignId);
  const r = await sql<{ seat_cap: number | null; taken: number }>`
    SELECT c.seat_cap, commerce.campaign_seats_taken(c.id) AS taken FROM commerce.price_campaign c WHERE c.id = ${campaignId}::uuid`.execute(
    trx,
  );
  const row = r.rows[0];
  if (row === undefined) return false;
  return row.seat_cap === null || row.taken < row.seat_cap;
}
