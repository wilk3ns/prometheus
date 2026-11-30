import type { DB } from '@prometheus/db';
import { sql, type Transaction } from 'kysely';
import { SWAPPABLE_STATUSES } from '../../apps/index.js';
import type { QuoteInputs } from '../app/ports.js';

/**
 * Review H-1: a swap-delta order may only ever perform ONE swap of the application it was quoted for, exactly as
 * quoted. Checked inside the caller's SERIALIZABLE transaction (no DDL needed: the predicate reads below conflict
 * with any concurrent writer of the same application / item / delta order, so one of two racing transactions is
 * retried and then sees the other's commit):
 *  - the application belongs to the applicant, is not swap-locked and is still in a swappable status;
 *  - it still points at the quoted old item, which is still ACTIVE and still carries the quoted cash;
 *  - no OTHER swap-delta order for this application is open or paid.
 * Used at order creation (refuse) and in WF-01's paid commit (FAILED + full refund + P0).
 */
export type SwapDeltaVerdict = 'OK' | 'LOCKED' | 'STALE';

type Swap = NonNullable<QuoteInputs['swap']>;

export async function checkSwapDeltaIn(
  trx: Transaction<DB>,
  applicantId: string | null,
  swap: Swap,
  ownOrderId: string | null,
): Promise<SwapDeltaVerdict> {
  if (applicantId === null) return 'STALE';
  const app = await trx
    .selectFrom('apps.application')
    .select(['status', 'swap_locked_at', 'order_item_id'])
    .where('id', '=', swap.applicationId)
    .where('applicant_id', '=', applicantId)
    .forUpdate()
    .executeTakeFirst();
  if (app === undefined) return 'STALE';
  if (app.swap_locked_at !== null) return 'LOCKED';
  if (!SWAPPABLE_STATUSES.some((s) => s === app.status))
    return app.status === 'SWAPPED_CLOSED' ? 'STALE' : 'LOCKED';
  if (app.order_item_id !== swap.oldItemId) return 'STALE';
  const item = await trx
    .selectFrom('commerce.order_item')
    .select(['item_status', 'effective_cash_eur_cents'])
    .where('id', '=', swap.oldItemId)
    .forUpdate()
    .executeTakeFirst();
  if (
    item === undefined ||
    item.item_status !== 'ACTIVE' ||
    item.effective_cash_eur_cents !== swap.paidCashCents
  ) {
    return 'STALE';
  }
  let others = trx
    .selectFrom('commerce.order')
    .select('id')
    .where('status', 'in', ['PENDING_PAYMENT', 'PENDING_PARENT', 'PAID'])
    .where(sql<boolean>`priced_inputs_json->>'kind' = 'SWAP_DELTA'`)
    .where(sql<boolean>`priced_inputs_json->'swap'->>'application_id' = ${swap.applicationId}`);
  if (ownOrderId !== null) others = others.where('id', '<>', ownOrderId);
  return (await others.executeTakeFirst()) === undefined ? 'OK' : 'STALE';
}
