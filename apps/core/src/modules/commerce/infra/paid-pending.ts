import { sql, type RawBuilder } from 'kysely';
import type { Trx } from './commerce-runner.js';

/** THE predicate "the order has an open `ORDER_PAID`", for a column reference or a bound id. */
export const paidPendingOf = (orderId: RawBuilder<unknown>): RawBuilder<boolean> => sql<boolean>`EXISTS (
  SELECT 1 FROM commerce.settlement_obligation paid
   WHERE paid.order_id = ${orderId} AND paid.kind = 'ORDER_PAID' AND paid.status IN ('PENDING', 'VENDOR_PENDING'))`;

/**
 * Whether the order's payment is still being committed: an open `ORDER_PAID` obligation (a 100 % credit order has one from its creation and
 * no PaymentIntent). Such an order is never cancelled. Read under the order lock (L2), which also blocks a new obligation of the order.
 */
export async function paidPendingIn(trx: Trx, orderId: string): Promise<boolean> {
  const r = await sql<{
    pending: boolean;
  }>`SELECT ${paidPendingOf(sql`${orderId}::uuid`)} AS pending`.execute(trx);
  return r.rows[0]?.pending === true;
}
