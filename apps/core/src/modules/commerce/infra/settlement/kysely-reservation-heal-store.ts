import type { Database } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import { sql } from 'kysely';
import type { HealOutcome, OrphanedOrder, ReservationHealStore } from '../../settlement/ports.js';
import type { CommerceRunner } from '../commerce-runner.js';
import { releaseForOrderIn } from '../credit-ledger.js';
import { lockScope } from '../lock-scope.js';
import { releaseCreditsAfterRefundIn } from '../settlement-store.js';

const PRIORITY = 9;
const PAGE = 100;
const FIRST_ID = '00000000-0000-0000-0000-000000000000';

/** `ReservationHealStore`: the candidate scan and the per-order heal transaction (own `commerceTx` under the H6 lock set). */
export class KyselyReservationHealStore implements ReservationHealStore {
  constructor(
    private readonly db: Database,
    private readonly runner: Pick<CommerceRunner, 'driver'>,
    private readonly ids: IdGen,
  ) {}

  async orphanedOrders(after?: OrphanedOrder): Promise<readonly OrphanedOrder[]> {
    const page = await sql<{ order_id: string; created_at: string }>`
      SELECT o.id AS order_id, o.created_at::text AS created_at FROM commerce."order" o
       WHERE o.status IN ('CANCELLED', 'FAILED')
         AND EXISTS (SELECT 1 FROM commerce.credit_head h WHERE h.order_id = o.id AND h.status = 'RESERVED')
         AND (o.created_at, o.id) > (${after?.createdAt ?? '-infinity'}::timestamptz, ${after?.orderId ?? FIRST_ID}::uuid)
       ORDER BY o.created_at, o.id LIMIT ${PAGE}`.execute(this.db);
    return page.rows.map((r) => ({ orderId: r.order_id, createdAt: r.created_at }));
  }

  healOrder(orderId: string, onOwnerMissing: (owners: number) => void): Promise<HealOutcome> {
    return this.runner.driver(PRIORITY, async (trx) => {
      await lockScope(trx, [orderId], [], (owners) => onOwnerMissing(owners.length));
      const o = await trx
        .selectFrom('commerce.order')
        .select(['status', 'provider_payment_intent_id'])
        .where('id', '=', orderId)
        .executeTakeFirst();
      if (o === undefined) return 'GONE' as const;
      if (o.status === 'CANCELLED') {
        await releaseForOrderIn(trx, orderId);
        return 'HEALED' as const;
      }
      if (o.status === 'FAILED' && o.provider_payment_intent_id !== null) {
        const refunded = await trx
          .selectFrom('commerce.settlement_obligation')
          .select('id')
          .where('kind', '=', 'FULL_REFUND')
          .where('status', '=', 'SUCCEEDED')
          .where('payment_intent_id', '=', o.provider_payment_intent_id)
          .limit(1)
          .executeTakeFirst();
        if (refunded !== undefined) {
          await releaseCreditsAfterRefundIn(trx, this.ids, orderId);
          return 'HEALED' as const;
        }
        const awaiting = await trx
          .selectFrom('commerce.settlement_obligation')
          .select('id')
          .where('kind', '=', 'FULL_REFUND')
          .where('status', '=', 'AWAITING_APPROVAL')
          .where('payment_intent_id', '=', o.provider_payment_intent_id)
          .limit(1)
          .executeTakeFirst();
        if (awaiting !== undefined) return 'AWAITING_APPROVAL' as const;
      }
      return 'UNEXPLAINED' as const;
    });
  }
}
