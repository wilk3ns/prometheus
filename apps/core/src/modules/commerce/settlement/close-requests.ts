import type { CloseReason } from '@prometheus/contracts';
import { OPEN_ORDER_STATUSES } from '../domain/rules.js';
import type { Trx } from '../infra/commerce-runner.js';
import type { ObligationWriter } from '../infra/obligation-store.js';

/**
 * Asks for an order to be closed: enqueues (or nudges) its single `CLOSE_ORDER` obligation (`close:${orderId}`) in the
 * caller's transaction, only while the order is still open. Returns the obligation id to kick, or `undefined` when
 * the order is gone or already closed. Never closes anything itself: T-CLOSE is the only path to CANCELLED.
 */
export async function requestClose(
  trx: Trx,
  writer: ObligationWriter,
  orderId: string,
  reason: CloseReason,
): Promise<string | undefined> {
  const o = await trx
    .selectFrom('commerce.order')
    .select('status')
    .where('id', '=', orderId)
    .executeTakeFirst();
  if (o === undefined || !OPEN_ORDER_STATUSES.some((s) => s === o.status)) return undefined;
  const r = await writer.enqueueIn(trx, {
    kind: 'CLOSE_ORDER',
    dedupeKey: `close:${orderId}`,
    orderId,
    reasonCode: reason,
  });
  return r.id;
}
