import type { Database } from '@prometheus/db';
import { pullTimersForwardIn, type ResolutionEventsPort } from '../../apps/index.js';
import { VEST_HOLD_MARKER } from '../app/ports.js';

/**
 * A head resolved: the reward-vest timers of its lineage (payload `origin_order_id` = the item's origin order) are pulled forward so the
 * next sweep re-reads CFO guard 2 at once. Elapsed time never decides the vest: this only shortens the wait for the fact that does.
 */
export class KyselyResolutionEvents implements ResolutionEventsPort {
  constructor(private readonly db: Database) {}

  async headResolved(orderItemId: string): Promise<void> {
    const item = await this.db
      .selectFrom('commerce.order_item')
      .select('origin_order_id')
      .where('id', '=', orderItemId)
      .executeTakeFirst();
    if (item?.origin_order_id == null) return;
    await pullTimersForwardIn(
      this.db,
      'REWARD_VEST_72H',
      'origin_order_id',
      item.origin_order_id,
      VEST_HOLD_MARKER,
    );
  }
}
