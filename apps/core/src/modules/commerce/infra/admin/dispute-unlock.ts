import { L0_ACQUIRE_SQL, pgErrorCode, toKysely, type TxScope } from '@prometheus/db';
import { sql } from 'kysely';
import { lineageRefsOf } from '../lineage.js';
import { lockScope } from '../lock-scope.js';
import { definerRowLocks } from '../row-locks.js';

export type DisputeUnlockOutcome =
  | { readonly kind: 'UNLOCKED'; readonly cleared: number }
  | { readonly kind: 'NOT_FOUND' }
  | { readonly kind: 'REFUSED'; readonly code: 'NOTHING_TO_UNLOCK' | 'DISPUTE_STILL_OPEN' };

/**
 * `POST /admin/applications/:applicationId/unlock-dispute-swap` on the commerce side (ENG-T5 section 0 rule 4, TECH_CONSULT-9 H3: "locked until the T7 Ops unlock"): a dispute that was
 * `won` AFTER a chargeback had been activated keeps the payment lineage of the application swap-locked. The unlock stamps `swap_unlocked_at` on those `won` disputes (it never rewrites `chargeback_activated_at`: that is the CB-06 numerator and an operator cannot edit it), under the
 * commerce lock hierarchy (L0 -> the lock set of the item's orders and the buyer, through the `commerce.api_lock_*` definers: the ops-api login holds no UPDATE on those rows), and then
 * asks the ONE definition of "disputed" whether the lineage is free: if any other dispute of it is still open the unlock is refused and the caller's transaction rolls the clearing back.
 *
 * The stamp itself is `commerce.api_unlock_dispute_swap` (ENG-T8 A1 M-1): the ops-api login has no UPDATE on `settlement_obligation`. The definer checks the operator's role, derives the lineage from
 * the application in SQL (the same fail-closed reading of the payment legs as `lineageRefsOf`), locks L2 -> L6 and stamps. This route has no step-up today and the definer invents none.
 */
export class KyselyDisputeUnlock {
  constructor(private readonly log: (event: Record<string, unknown>) => void) {}

  async unlock(
    tx: TxScope,
    input: { readonly applicationId: string; readonly adminId: string },
  ): Promise<DisputeUnlockOutcome> {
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
    await lockScope(
      trx,
      refs.orderIds,
      [app.applicant_id],
      (owners) => this.log({ event: 'CREDIT_OWNER_MISSING', severity: 'P1', owners: owners.length }),
      definerRowLocks,
    );
    // a refusal is an answer, not a poisoned transaction: the SAVEPOINT keeps the caller's transaction usable until it rolls back by itself
    await sql`SAVEPOINT dispute_unlock`.execute(trx);
    try {
      const { rows } = await sql<{ cleared: number }>`
        SELECT commerce.api_unlock_dispute_swap(${input.adminId}::uuid, ${input.applicationId}::uuid) AS cleared`.execute(
        trx,
      );
      await sql`RELEASE SAVEPOINT dispute_unlock`.execute(trx);
      const cleared = rows[0]?.cleared ?? 0;
      return cleared === 0 ? { kind: 'REFUSED', code: 'NOTHING_TO_UNLOCK' } : { kind: 'UNLOCKED', cleared };
    } catch (error) {
      if (
        pgErrorCode(error) === '55000' &&
        error instanceof Error &&
        error.message === 'DISPUTE_STILL_OPEN'
      ) {
        await sql`ROLLBACK TO SAVEPOINT dispute_unlock`.execute(trx);
        return { kind: 'REFUSED', code: 'DISPUTE_STILL_OPEN' };
      }
      throw error;
    }
  }
}
