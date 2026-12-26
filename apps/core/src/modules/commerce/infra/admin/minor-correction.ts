import { L0_ACQUIRE_SQL, toKysely, type TxScope } from '@prometheus/db';
import { sql } from 'kysely';
import { incidentKey, type IncidentSinkPort } from '../../../ops/index.js';
import { OPEN_ORDER_STATUSES } from '../../domain/rules.js';
import { requestClose } from '../../settlement/close-requests.js';
import { lockOrdersAsc } from '../lock-set.js';
import { lockApplicant } from '../locks.js';
import type { ObligationWriter } from '../obligation-store.js';
import { definerRowLocks } from '../row-locks.js';

/** What a correction into a minor means for the student's orders. */
interface MinorOrderEffects {
  readonly closingOrderIds: readonly string[];
  readonly paidOrderIds: readonly string[];
}

/**
 * ENG-T8 M-10, the commerce side of an ops profile correction, INSIDE the admin transaction: L0 and L1 before the profile changes (every checkout and payment of the student waits for the same locks), then
 * for the orders that were opened without a guardian:
 *
 *  - an open one gets its parent links revoked now and a `CLOSE_ORDER` with reason `MINOR_REATTEST`; the settlement machine cancels it (the order's status is not written here). A payment that is already
 *    in flight is refused and refunded by the paid commit (rule 9b);
 *  - a paid one stays as it is, contract included: one P1 per order asks a human.
 */
export class KyselyMinorCorrection {
  constructor(
    private readonly writer: ObligationWriter,
    private readonly incidents: IncidentSinkPort,
  ) {}

  /** L0, then L1; `false` when there is no such student. */
  async lockStudent(tx: TxScope, applicantId: string): Promise<boolean> {
    const trx = toKysely(tx);
    await sql.raw(L0_ACQUIRE_SQL).execute(trx);
    return lockApplicant(trx, applicantId, definerRowLocks);
  }

  async applyToOrders(
    tx: TxScope,
    input: { readonly adminId: string; readonly challengeSha256: string; readonly applicantId: string },
  ): Promise<MinorOrderEffects> {
    const trx = toKysely(tx);
    // read under L0: no other transaction can open, pay or close an order of anybody meanwhile
    const orders = await trx
      .selectFrom('commerce.order')
      .select(['id', 'status'])
      .where('applicant_id', '=', input.applicantId)
      .where('requires_guardian', '=', false)
      .where('status', 'in', [...OPEN_ORDER_STATUSES, 'PAID', 'PARTIALLY_REFUNDED'])
      .orderBy('id')
      .execute();
    const open = orders.filter((o) => OPEN_ORDER_STATUSES.some((s) => s === o.status)).map((o) => o.id);
    const paid = orders.map((o) => o.id).filter((id) => !open.includes(id));
    if (open.length > 0) {
      await lockOrdersAsc(trx, open, definerRowLocks);
      await sql`SELECT commerce.api_revoke_links_of_orders(${input.adminId}::uuid, ${input.challengeSha256}::bpchar, ${open}::uuid[])`.execute(
        trx,
      );
      for (const id of open) await requestClose(trx, this.writer, id, 'MINOR_REATTEST', definerRowLocks);
    }
    for (const orderId of paid)
      await this.incidents.raiseIn(tx, {
        priority: 'P1',
        category: 'MINOR_CORRECTION_PAID_ORDER',
        dedupeKey: incidentKey('minor-paid-order', orderId),
        applicantId: input.applicantId,
        summary: { orderId },
      });
    return { closingOrderIds: open, paidOrderIds: paid };
  }
}
