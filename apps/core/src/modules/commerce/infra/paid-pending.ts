import type { Trx } from './commerce-runner.js';

/**
 * Whether the order's payment is still being committed: an open `ORDER_PAID` obligation (a 100 % credit order has one from its creation and
 * no PaymentIntent). Such an order is never cancelled. Read under the order lock (L2), which also blocks a new obligation of the order.
 */
export async function paidPendingIn(trx: Trx, orderId: string): Promise<boolean> {
  const r = await trx
    .selectFrom('commerce.settlement_obligation')
    .select('id')
    .where('kind', '=', 'ORDER_PAID')
    .where('order_id', '=', orderId)
    .where('status', 'in', ['PENDING', 'VENDOR_PENDING'])
    .limit(1)
    .executeTakeFirst();
  return r !== undefined;
}
