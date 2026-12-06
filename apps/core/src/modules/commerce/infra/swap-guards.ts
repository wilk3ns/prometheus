import type { DB } from '@prometheus/db';
import type { Transaction } from 'kysely';

/**
 * CAS owner of "one swap per order item" (lock levels L4 / L5 are redundant with it): the old item moves from ACTIVE to
 * SWAPPED_PRE_PREFILL only if it still is ACTIVE. A swap that lost every lock to a competitor finds 0 rows. Named so a
 * removal test can replace it by its unconditional twin (consult-4 TQ1: no production toggle).
 */
export async function closeItemForSwapIn(trx: Transaction<DB>, itemId: string): Promise<boolean> {
  const r = await trx
    .updateTable('commerce.order_item')
    .set({ item_status: 'SWAPPED_PRE_PREFILL' })
    .where('id', '=', itemId)
    .where('item_status', '=', 'ACTIVE')
    .executeTakeFirst();
  return r.numUpdatedRows === 1n;
}
