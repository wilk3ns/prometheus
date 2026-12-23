import { sql } from 'kysely';
import {
  CAMPAIGN_HOLD_SIGNAL_RETENTION_DAYS,
  type HoldOrigin,
  type SeatStanding,
} from '../domain/campaign-hold.js';
import { OPEN_ORDER_STATUSES } from '../domain/rules.js';
import type { Executor } from './executor.js';

/**
 * The reads and writes behind the anti-squatting rules of a campaign seat (ENG-T8 ADR-S-T8-11). The reads are exact for the order
 * that is about to take a seat because order-create runs them under the campaign's leaf lock (`campaign-seats.ts`).
 */

const openStatuses = sql.join(OPEN_ORDER_STATUSES.map((s) => sql.val(s)));

/**
 * What a buyer asking for a new seat already holds: an order of theirs carrying the campaign that is paid (a refunded one keeps its
 * seat) or open, and the open holds created from the same address. `excludeOrderIds` are set aside (the order being paid; the open
 * orders a new one would replace); the seats those of the buyer still hold are counted apart, for `loadPricingState`.
 */
export async function seatStandingIn(
  ex: Executor,
  args: {
    readonly applicantId: string;
    readonly campaignId: string;
    readonly origin: HoldOrigin;
    readonly excludeOrderIds: readonly string[];
  },
): Promise<SeatStanding> {
  const excluded = sql`${sql.val(args.excludeOrderIds)}::uuid[]`;
  const { rows } = await sql<{ other: boolean; holds: number; own: number }>`
    SELECT EXISTS (SELECT 1 FROM commerce."order" o
                    WHERE o.applicant_id = ${args.applicantId}::uuid AND o.campaign_id = ${args.campaignId}::uuid
                      AND (o.paid_at IS NOT NULL OR o.status IN (${openStatuses})) AND NOT (o.id = ANY(${excluded}))) AS other,
           (SELECT count(*)::int FROM commerce.campaign_hold_signal s JOIN commerce."order" o ON o.id = s.order_id
             WHERE s.campaign_id = ${args.campaignId}::uuid AND s.ip_hmac = ${args.origin.ipRef}
               AND o.status IN (${openStatuses}) AND NOT (o.id = ANY(${excluded}))) AS holds,
           (SELECT count(*)::int FROM commerce."order" o
             WHERE o.applicant_id = ${args.applicantId}::uuid AND o.campaign_id = ${args.campaignId}::uuid
               AND o.status IN (${openStatuses}) AND o.id = ANY(${excluded})) AS own`.execute(ex);
  return {
    hasOtherSeat: rows[0]?.other === true,
    openHoldsFromOrigin: rows[0]?.holds ?? 0,
    ownReplaceableSeats: rows[0]?.own ?? 0,
  };
}

/** The signal of a campaign-priced order (nothing for an unknown address). */
export async function recordHoldSignalIn(
  ex: Executor,
  orderId: string,
  campaignId: string,
  origin: HoldOrigin,
): Promise<void> {
  if (origin.ipRef === null) return;
  await ex
    .insertInto('commerce.campaign_hold_signal')
    .values({
      order_id: orderId,
      campaign_id: campaignId,
      ip_hmac: origin.ipRef,
      trusted_net: origin.trustedNet,
    })
    .execute();
}

/** Retention (A1 M-14): signals older than the period are deleted, whatever became of their order. */
export async function purgeHoldSignalsIn(ex: Executor, now: Date): Promise<number> {
  const cutoff = new Date(now.getTime() - CAMPAIGN_HOLD_SIGNAL_RETENTION_DAYS * 86_400_000);
  const r = await ex
    .deleteFrom('commerce.campaign_hold_signal')
    .where('created_at', '<', cutoff)
    .executeTakeFirst();
  return Number(r.numDeletedRows);
}

/** The seat cap of the campaign in force and the open (unpaid) orders carrying it; `undefined` without a capped campaign. */
export async function openHoldCountIn(
  ex: Executor,
): Promise<{ readonly campaignId: string; readonly open: number; readonly seatCap: number } | undefined> {
  const { rows } = await sql<{ id: string; seat_cap: number; open: number }>`
    SELECT c.id, c.seat_cap,
           (SELECT count(*)::int FROM commerce."order" o WHERE o.campaign_id = c.id AND o.status IN (${openStatuses})) AS open
      FROM commerce.active_campaign() c WHERE c.seat_cap IS NOT NULL`.execute(ex);
  const row = rows[0];
  return row === undefined ? undefined : { campaignId: row.id, open: row.open, seatCap: row.seat_cap };
}
