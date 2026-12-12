import type { DB } from '@prometheus/db';
import { sql, type Kysely, type Selectable } from 'kysely';
import { parseLegs } from '../domain/swap-legs.js';

type Ex = Kysely<DB>;
type ItemRow = Selectable<DB['commerce.order_item']>;

/** Order ids and PaymentIntent ids of one item's payment lineage: its own order and every leg (`item.order_id` U legs). */
export interface LineageRefs {
  readonly orderIds: readonly string[];
  readonly paymentIntentIds: readonly string[];
}

export function lineageRefsOf(
  item: Pick<ItemRow, 'order_id' | 'source_payment_legs_json'>,
  orderPaymentIntentId: string | null,
): LineageRefs | undefined {
  const legs = parseLegs(item.source_payment_legs_json);
  if (legs === undefined) return undefined;
  return {
    orderIds: [...new Set([item.order_id, ...legs.map((l) => l.orderId)])].sort(),
    paymentIntentIds: [
      ...new Set([
        ...(orderPaymentIntentId === null ? [] : [orderPaymentIntentId]),
        ...legs.flatMap((l) => (l.paymentIntentId === null ? [] : [l.paymentIntentId])),
      ]),
    ].sort(),
  };
}

/**
 * `lineageDisputed` (ENG-T5 section 0 rule 4 as ruled by TECH_CONSULT-9 H3): true iff ANY order of the lineage is
 * `DISPUTED`, or ANY dispute row of the lineage (by order or by PaymentIntent) is
 *   - unknown / `needs_response` / `under_review` / `lost`, or an inquiry (`warning_needs_response`, `warning_under_review`),
 *   - or `won` AFTER a chargeback had been activated (`chargeback_activated_at`) and not yet unlocked by Ops (`swap_unlocked_at`, B7).
 * A `warning_closed` inquiry and a FIRST-SEEN `won` do not lock. The refund gate (`SettlementStore.blockingDispute`)
 * is deliberately a different, narrower predicate.
 */
export async function lineageDisputedIn(ex: Ex, refs: LineageRefs): Promise<boolean> {
  if (refs.orderIds.length === 0 && refs.paymentIntentIds.length === 0) return false;
  const { rows } = await sql<{ disputed: boolean }>`
    SELECT (
      EXISTS (SELECT 1 FROM commerce."order" o WHERE o.id = ANY(${[...refs.orderIds]}::uuid[]) AND o.status = 'DISPUTED')
      OR EXISTS (
        SELECT 1 FROM commerce.settlement_obligation so
         WHERE so.kind = 'DISPUTE'
           AND (so.order_id = ANY(${[...refs.orderIds]}::uuid[]) OR so.payment_intent_id = ANY(${[...refs.paymentIntentIds]}::text[]))
           AND (so.dispute_status IS NULL
                OR so.dispute_status IN ('needs_response','under_review','warning_needs_response','warning_under_review','lost')
                OR (so.dispute_status = 'won' AND so.chargeback_activated_at IS NOT NULL AND so.swap_unlocked_at IS NULL)))
    ) AS disputed`.execute(ex);
  return rows[0]?.disputed === true;
}
