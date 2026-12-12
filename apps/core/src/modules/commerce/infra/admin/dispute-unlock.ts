import { L0_ACQUIRE_SQL, toKysely, type TxScope } from '@prometheus/db';
import { sql } from 'kysely';
import { lineageDisputedIn, lineageRefsOf } from '../lineage.js';
import { lockScope } from '../lock-scope.js';

export type DisputeUnlockOutcome =
  | { readonly kind: 'UNLOCKED'; readonly cleared: number }
  | { readonly kind: 'NOT_FOUND' }
  | { readonly kind: 'REFUSED'; readonly code: 'NOTHING_TO_UNLOCK' | 'DISPUTE_STILL_OPEN' };

/**
 * `POST /admin/applications/:applicationId/unlock-dispute-swap` on the commerce side (ENG-T5 section 0 rule 4, TECH_CONSULT-9 H3: "locked until the T7 Ops unlock"): a dispute that was
 * `won` AFTER a chargeback had been activated keeps the payment lineage of the application swap-locked. The unlock stamps `swap_unlocked_at` on those `won` disputes (it never rewrites `chargeback_activated_at`: that is the CB-06 numerator and an operator cannot edit it), under the
 * commerce lock hierarchy (L0 -> the lock set of the item's orders and the buyer), and then asks the ONE definition of "disputed" (`lineageDisputedIn`) whether the lineage is
 * free: if any other dispute of it is still open the unlock is refused and the caller's transaction rolls the clearing back.
 */
export class KyselyDisputeUnlock {
  constructor(private readonly log: (event: Record<string, unknown>) => void) {}

  async unlock(tx: TxScope, input: { readonly applicationId: string }): Promise<DisputeUnlockOutcome> {
    const trx = toKysely(tx);
    await sql.raw(L0_ACQUIRE_SQL).execute(trx);
    const app = await trx
      .selectFrom('apps.application')
      .select(['order_item_id', 'applicant_id'])
      .where('id', '=', input.applicationId)
      .executeTakeFirst();
    if (app === undefined) return { kind: 'NOT_FOUND' };
    const item = await trx
      .selectFrom('commerce.order_item')
      .select(['order_id', 'source_payment_legs_json'])
      .where('id', '=', app.order_item_id)
      .executeTakeFirst();
    const refs = item === undefined ? undefined : lineageRefsOf(item, null);
    if (refs === undefined) return { kind: 'REFUSED', code: 'NOTHING_TO_UNLOCK' };
    await lockScope(trx, refs.orderIds, [app.applicant_id], (owners) =>
      this.log({ event: 'CREDIT_OWNER_MISSING', severity: 'P1', owners: owners.length }),
    );
    const disputes = await trx
      .selectFrom('commerce.settlement_obligation as so')
      .select(['so.id', 'so.dispute_status', 'so.chargeback_activated_at', 'so.swap_unlocked_at'])
      .where('so.kind', '=', 'DISPUTE')
      .where((eb) =>
        eb.or([
          eb('so.order_id', 'in', [...refs.orderIds]),
          ...(refs.paymentIntentIds.length === 0
            ? []
            : [eb('so.payment_intent_id', 'in', [...refs.paymentIntentIds])]),
        ]),
      )
      .orderBy('so.id')
      .forUpdate()
      .execute();
    const clearable = disputes.filter(
      (d) => d.dispute_status === 'won' && d.chargeback_activated_at !== null && d.swap_unlocked_at === null,
    );
    if (clearable.length === 0) return { kind: 'REFUSED', code: 'NOTHING_TO_UNLOCK' };
    await trx
      .updateTable('commerce.settlement_obligation')
      .set({ swap_unlocked_at: sql`now()` })
      .where(
        'id',
        'in',
        clearable.map((d) => d.id),
      )
      .execute();
    if (await lineageDisputedIn(trx, refs)) return { kind: 'REFUSED', code: 'DISPUTE_STILL_OPEN' };
    return { kind: 'UNLOCKED', cleared: clearable.length };
  }
}
