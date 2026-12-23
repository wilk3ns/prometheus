import type { CloseReason } from '@prometheus/contracts';
import { sql } from 'kysely';
import { cancelTimersIn } from '../../apps/index.js';
import type { Trx } from './commerce-runner.js';
import { releaseForOrderIn } from './credit-ledger.js';

/**
 * THE body of CANCELLED (ENG-T8 A1 H-6): credits released, the order closed, parent links revoked, its timers cancelled. Every path that
 * cancels an order runs it: the `CLOSE_ORDER` handler (after its vendor calls) and the inline close of an order that never had an intent.
 * The caller has locked the order (L2), seen it open, and owns the `CLOSE_ORDER` obligation it settles in the same transaction.
 */
export async function cancelOpenOrderIn(trx: Trx, orderId: string, reason: CloseReason): Promise<void> {
  await releaseForOrderIn(trx, orderId);
  await trx
    .updateTable('commerce.order')
    .set({ status: 'CANCELLED', close_reason: reason, closed_at: sql`now()` })
    .where('id', '=', orderId)
    .execute();
  const links = await trx
    .updateTable('commerce.parent_pay_link')
    .set({ status: reason === 'LINK_EXPIRED' || reason === 'WINDOW_EXPIRED' ? 'EXPIRED' : 'REVOKED' })
    .where('order_id', '=', orderId)
    .where('status', '=', 'ACTIVE')
    .returning('id')
    .execute();
  await cancelTimersIn(trx, orderId, ['ORDER_PAYMENT_WINDOW']);
  for (const l of links) await cancelTimersIn(trx, l.id, ['PARENT_LINK_EXPIRY']);
}
