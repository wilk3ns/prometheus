import { manualRefundRoomCents } from '@prometheus/contracts';
import { L0_ACQUIRE_SQL, pgErrorCode, toKysely, type TxScope } from '@prometheus/db';
import { sql } from 'kysely';
import { requestGroupKey } from '../../domain/refund-approval.js';
import { lockApplicantAndOrder } from '../locks.js';
import type { ObligationWriter } from '../obligation-store.js';
import type { RefundApprovalStore } from '../refund-approval-store.js';
import { definerRowLocks } from '../row-locks.js';

export type ManualRefundOpened =
  | { readonly kind: 'OPENED'; readonly legId: string }
  | { readonly kind: 'EXISTS'; readonly status: 'PENDING_APPROVAL' | 'APPROVED'; readonly sameShape: boolean }
  | { readonly kind: 'ORDER_NOT_FOUND' }
  | {
      readonly kind: 'NOT_REFUNDABLE';
      readonly reason:
        'ORDER_NOT_PAID' | 'NO_PAYMENT_INTENT' | 'AMOUNT_EXCEEDS_REFUNDABLE' | 'ORDER_MANUAL_CAP_EXCEEDED';
    };

/** The order states a card refund may be requested in: paid, or paid and already partly refunded (a refunded order has nothing left; a disputed one belongs to the dispute machine). */
const REFUNDABLE_ORDER_STATUSES: ReadonlySet<string> = new Set(['PAID', 'PARTIALLY_REFUNDED']);

/**
 * `POST /admin/orders/:orderId/refund` on the commerce side (architect RBAC-MATRIX 4.3; FO-T6-1, founder 2026-12-10 "no need to approve a manual refund request"): INSIDE
 * the ops-api's admin transaction (the runner has consumed the step-up challenge in it) the lock hierarchy is taken L0 -> L1 applicant -> L2 order, the staff
 * request (`OPS_MANUAL`, group key `ops:<request_id>`) and its one `AWAITING_APPROVAL` PARTIAL_REFUND leg are written, and `commerce.api_self_approve_manual_refund` (which
 * recomputes the signed payload hash in SQL) releases the leg in the same transaction when the creator's authority covers it. This class decides nothing about WHO may
 * self-approve: the admin service asks the pure `selfApproval` rule, and the database re-checks role and cap in `refund_approve_core`.
 */
export class KyselyManualRefund {
  constructor(
    private readonly approvals: RefundApprovalStore,
    private readonly writer: ObligationWriter,
  ) {}

  async open(
    tx: TxScope,
    input: {
      readonly requestId: string;
      readonly orderId: string;
      readonly amountCents: bigint;
      readonly reasonCode: string;
      readonly createdByAdminId: string;
    },
  ): Promise<ManualRefundOpened> {
    const trx = toKysely(tx);
    await sql.raw(L0_ACQUIRE_SQL).execute(trx);
    if (!(await lockApplicantAndOrder(trx, input.orderId, definerRowLocks)))
      return { kind: 'ORDER_NOT_FOUND' };
    const groupKey = requestGroupKey.ops(input.requestId);
    const existing = await trx
      .selectFrom('commerce.refund_approval_request')
      .select(['status', 'order_id', 'amount_eur_cents'])
      .where('group_key', '=', groupKey)
      .executeTakeFirst();
    if (existing !== undefined)
      return {
        kind: 'EXISTS',
        status: existing.status === 'APPROVED' ? 'APPROVED' : 'PENDING_APPROVAL',
        sameShape:
          existing.order_id === input.orderId && existing.amount_eur_cents === input.amountCents.toString(),
      };
    const order = await trx
      .selectFrom('commerce.order')
      .select(['status', 'gross_eur_cents', 'provider_payment_intent_id'])
      .where('id', '=', input.orderId)
      .executeTakeFirstOrThrow();
    if (!REFUNDABLE_ORDER_STATUSES.has(order.status))
      return { kind: 'NOT_REFUNDABLE', reason: 'ORDER_NOT_PAID' };
    if (order.provider_payment_intent_id === null)
      return { kind: 'NOT_REFUNDABLE', reason: 'NO_PAYMENT_INTENT' };
    // every refund promise of the order, whatever its state (a failed leg that ops settled is still money out): a FULL_REFUND moves what the vendor holds, i.e. the whole gross
    const gross = BigInt(order.gross_eur_cents);
    const committed = await sql<{ committed: string }>`
      SELECT coalesce(sum(CASE WHEN kind = 'FULL_REFUND' THEN ${gross.toString()}::bigint ELSE amount_eur_cents END), 0)::text AS committed
        FROM commerce.settlement_obligation
       WHERE order_id = ${input.orderId}::uuid AND kind IN ('FULL_REFUND', 'PARTIAL_REFUND')`.execute(trx);
    const refundable = gross - BigInt(committed.rows[0]?.committed ?? '0');
    if (input.amountCents > refundable)
      return { kind: 'NOT_REFUNDABLE', reason: 'AMOUNT_EXCEEDS_REFUNDABLE' };
    // U-7: every staff-created refund of the order together stays within min(what the card paid, EUR 1,000); the guard trigger of 0025 is the backstop of this check
    const requested = await sql<{ requested: string }>`
      SELECT coalesce(sum(amount_eur_cents), 0)::text AS requested
        FROM commerce.refund_approval_request
       WHERE order_id = ${input.orderId}::uuid AND category = 'OPS_MANUAL'`.execute(trx);
    if (
      input.amountCents >
      BigInt(manualRefundRoomCents(Number(gross), Number(requested.rows[0]?.requested ?? '0')))
    )
      return { kind: 'NOT_REFUNDABLE', reason: 'ORDER_MANUAL_CAP_EXCEEDED' };
    await this.approvals.insertIn(trx, input.requestId, {
      category: 'OPS_MANUAL',
      orderId: input.orderId,
      orderItemId: null,
      groupKey,
      amountCents: input.amountCents,
      createdByAdminId: input.createdByAdminId,
    });
    const leg = await this.writer.enqueueIn(trx, {
      kind: 'PARTIAL_REFUND',
      refundApprovalRequestId: input.requestId,
      dedupeKey: `refund:ops:${input.requestId}`,
      orderId: input.orderId,
      orderItemId: null,
      paymentIntentId: order.provider_payment_intent_id,
      amountCents: input.amountCents,
      reasonCode: input.reasonCode,
    });
    return { kind: 'OPENED', legId: leg.id };
  }

  async refundCap(tx: TxScope, adminId: string): Promise<bigint | null> {
    const row = await toKysely(tx)
      .selectFrom('ops.admin_user')
      .select('refund_cap_eur_cents')
      .where('id', '=', adminId)
      .executeTakeFirst();
    return row?.refund_cap_eur_cents == null ? null : BigInt(row.refund_cap_eur_cents);
  }

  async selfApprovedTotal(tx: TxScope, orderId: string, adminId: string): Promise<bigint> {
    const row = await toKysely(tx)
      .selectFrom('commerce.refund_approval_request')
      .select(sql<string>`coalesce(sum(amount_eur_cents), 0)::text`.as('total'))
      .where('order_id', '=', orderId)
      .where('category', '=', 'OPS_MANUAL')
      .where('status', '=', 'APPROVED')
      .where('created_by_admin_id', '=', adminId)
      .where('approved_by_admin_id', '=', adminId)
      .executeTakeFirstOrThrow();
    return BigInt(row.total);
  }

  async selfApprove(
    tx: TxScope,
    input: {
      readonly requestId: string;
      readonly adminId: string;
      readonly challengeSha256: string;
      readonly reasonCode: string;
    },
  ): Promise<{ readonly kind: 'APPROVED'; readonly released: number } | { readonly kind: 'REFUSED' }> {
    const trx = toKysely(tx);
    // a refusal is an answer (the request then queues), not a poisoned transaction: the SAVEPOINT keeps the caller's transaction usable
    await sql`SAVEPOINT manual_refund_self_approve`.execute(trx);
    let released: ReadonlyArray<{ obligation_id: string; newly_approved: boolean }>;
    try {
      released = (
        await sql<{ obligation_id: string; newly_approved: boolean }>`
          SELECT * FROM commerce.api_self_approve_manual_refund(${input.requestId}::uuid, ${input.adminId}::uuid, ${input.challengeSha256}::bpchar, ${input.reasonCode})`.execute(
          trx,
        )
      ).rows;
      await sql`RELEASE SAVEPOINT manual_refund_self_approve`.execute(trx);
    } catch (error) {
      if (pgErrorCode(error) !== '42501') throw error;
      await sql`ROLLBACK TO SAVEPOINT manual_refund_self_approve`.execute(trx);
      return { kind: 'REFUSED' };
    }
    const newly = released.filter((l) => l.newly_approved);
    for (const leg of newly) await this.writer.armIn(trx, leg.obligation_id, 0);
    return { kind: 'APPROVED', released: newly.length };
  }

  async raisePendingTicket(
    tx: TxScope,
    input: { readonly requestId: string; readonly amountCents: bigint },
  ): Promise<void> {
    await this.approvals.raisePendingIn(toKysely(tx), input.requestId, {
      category: 'OPS_MANUAL',
      amountCents: input.amountCents,
    });
  }
}
