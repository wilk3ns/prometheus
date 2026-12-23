import type { CloseReason } from '@prometheus/contracts';
import { OPEN_ORDER_STATUSES } from '../domain/rules.js';
import type { Trx } from '../infra/commerce-runner.js';
import { lockOrder } from '../infra/locks.js';
import type { ObligationWriter } from '../infra/obligation-store.js';
import { directRowLocks, type RowLocks } from '../infra/row-locks.js';

/**
 * Asks for an order to be closed: enqueues (or nudges) its single `CLOSE_ORDER` obligation (`close:${orderId}`) in the
 * caller's transaction, only while the order is still open. Returns the obligation id to kick, or `undefined` when
 * the order is gone or already closed. Never closes anything itself (`cancelOpenOrderIn` does).
 *
 * The order is locked (L2) BEFORE the obligation is written: the insert takes a key lock on the order for its foreign key, so an expiry
 * timer enqueueing without the lock deadlocks against a transaction that holds the order and then enqueues the same `close:` key.
 */
export async function requestClose(
  trx: Trx,
  writer: ObligationWriter,
  orderId: string,
  reason: CloseReason,
  rowLocks: RowLocks = directRowLocks,
): Promise<string | undefined> {
  const o = await lockOrder(trx, orderId, rowLocks);
  if (o === undefined || !OPEN_ORDER_STATUSES.some((s) => s === o.status)) return undefined;
  const r = await writer.enqueueIn(trx, {
    kind: 'CLOSE_ORDER',
    dedupeKey: `close:${orderId}`,
    orderId,
    reasonCode: reason,
  });
  return r.id;
}
