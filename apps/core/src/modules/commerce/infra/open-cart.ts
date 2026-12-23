import { sql } from 'kysely';
import { requestClose } from '../settlement/close-requests.js';
import { INTENT_ATTACH_GRACE_SECONDS, OPEN_ORDER_STATUSES } from '../domain/rules.js';
import type { Trx } from './commerce-runner.js';
import { lockOrdersAsc } from './lock-set.js';
import type { ObligationWriter } from './obligation-store.js';
import { cancelOpenOrderIn } from './order-cancel.js';
import { paidPendingIn } from './paid-pending.js';

export type OpenCartResolution =
  /** Every earlier open CART order of the buyer is closed now; `closedOrderIds` were cancelled in this transaction. */
  | { readonly kind: 'CLEAR'; readonly closedOrderIds: readonly string[] }
  /** One of them has an intent (the vendor has to be asked) or its intent is being created right now: nothing was changed. */
  | { readonly kind: 'CLOSING' }
  /** One of them is being paid (a pending `ORDER_PAID`, with or without an intent): nothing was changed. */
  | { readonly kind: 'PAYING' };

/**
 * One open CART order per applicant (ENG-T8 A1 H-6, `uq_order_open_cart`), inside the order-create transaction, after L0 and L1 and
 * before the campaign leaf lock: the open CART orders are locked (L2, ascending by id) and either all closed here or none is.
 * An order with no PaymentIntent is closed with no vendor call, except a payment order so young that its intent is being created now.
 * A `SWAP_DELTA` order is another kind of open order and is never touched.
 */
export async function resolveOpenCartsIn(
  trx: Trx,
  writer: ObligationWriter,
  applicantId: string,
): Promise<OpenCartResolution> {
  const open = await trx
    .selectFrom('commerce.order')
    .select('id')
    .where('applicant_id', '=', applicantId)
    .where('order_kind', '=', 'CART')
    .where('status', 'in', [...OPEN_ORDER_STATUSES])
    .execute();
  if (open.length === 0) return { kind: 'CLEAR', closedOrderIds: [] };
  const ids = await lockOrdersAsc(
    trx,
    open.map((o) => o.id),
  );
  // read AFTER the locks: a close or a payment that committed while this waited is seen (READ COMMITTED)
  const locked = await trx
    .selectFrom('commerce.order')
    .select([
      'id',
      'status',
      'provider_payment_intent_id',
      sql<boolean>`created_at > now() - ${INTENT_ATTACH_GRACE_SECONDS} * interval '1 second'`.as('young'),
    ])
    .where('id', 'in', [...ids])
    .where('status', 'in', [...OPEN_ORDER_STATUSES])
    .orderBy('id')
    .execute();
  for (const o of locked) if (await paidPendingIn(trx, o.id)) return { kind: 'PAYING' };
  const closing = locked.some(
    (o) => o.provider_payment_intent_id !== null || (o.status === 'PENDING_PAYMENT' && o.young),
  );
  if (closing) return { kind: 'CLOSING' };
  for (const o of locked) await closeInlineIn(trx, writer, o.id);
  return { kind: 'CLEAR', closedOrderIds: locked.map((o) => o.id) };
}

/** The `CLOSE_ORDER` obligation is created (or found) and settled with the close, so no driver ever finds the order half done. */
async function closeInlineIn(trx: Trx, writer: ObligationWriter, orderId: string): Promise<void> {
  const obligationId = await requestClose(trx, writer, orderId, 'CART_EDIT');
  if (obligationId === undefined) return;
  await cancelOpenOrderIn(trx, orderId, 'CART_EDIT');
  await writer.settleOpenIn(trx, obligationId, 'SUCCEEDED', 'CLOSED');
}
