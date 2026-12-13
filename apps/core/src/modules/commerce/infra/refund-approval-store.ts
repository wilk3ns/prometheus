import { asTxScope } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import { incidentKey, type IncidentSinkPort } from '../../ops/index.js';
import type { RefundCategory } from '../domain/refund-approval.js';
import type { Trx } from './commerce-runner.js';

export interface OpenRefundRequest {
  readonly category: RefundCategory;
  readonly orderId: string;
  /** NULL for PAYMENT_INTEGRITY and OPS_MANUAL. */
  readonly orderItemId: string | null;
  /** `item:<order_item_id>` | `pi:<payment_intent_id>` | `ops:<request_id>` (the column CHECK pins the shape). */
  readonly groupKey: string;
  /** NULL only for a PAYMENT_INTEGRITY request whose charge could not be bound (SUPER_ADMIN only). */
  readonly amountCents: bigint | null;
  /** The staff member who created an OPS_MANUAL request (a request needs one: the approver is never its creator). Absent for every system request. */
  readonly createdByAdminId?: string;
}

/**
 * `commerce.refund_approval_request` writer (FO-T6-1, TC-20 2.5). `openIn` runs INSIDE the transaction that makes the refund necessary,
 * so the request, its `AWAITING_APPROVAL` legs and its ticket commit or roll back together (TC-21 B-11 c). app_core holds INSERT on seven
 * columns only: it can never write a status, so a request is always born `PENDING_APPROVAL`.
 */
export class RefundApprovalStore {
  constructor(
    private readonly ids: IdGen,
    private readonly incidents: IncidentSinkPort,
    private readonly log: (event: Record<string, unknown>) => void,
  ) {}

  /** `INSERT ... ON CONFLICT (group_key) DO NOTHING`, then the winner's id; the ticket is raised once, by the transaction that created the row. */
  async openIn(trx: Trx, r: OpenRefundRequest): Promise<{ readonly id: string; readonly created: boolean }> {
    const opened = await this.insertIn(trx, this.ids.next(), r);
    if (opened.created) await this.raisePendingIn(trx, opened.id, r);
    return opened;
  }

  /**
   * The request row alone, under a caller-chosen id (the staff manual refund names its request before the passkey signs it). The ticket is a separate step
   * (`raisePendingIn`): a staff request that is approved by its own creator in the same transaction never waits, so it never raises one.
   */
  async insertIn(
    trx: Trx,
    id: string,
    r: OpenRefundRequest,
  ): Promise<{ readonly id: string; readonly created: boolean }> {
    const inserted = await trx
      .insertInto('commerce.refund_approval_request')
      .values({
        id,
        group_key: r.groupKey,
        category: r.category,
        order_id: r.orderId,
        order_item_id: r.orderItemId,
        amount_eur_cents: r.amountCents === null ? null : r.amountCents.toString(),
        ...(r.createdByAdminId === undefined ? {} : { created_by_admin_id: r.createdByAdminId }),
      })
      .onConflict((oc) => oc.column('group_key').doNothing())
      .returning('id')
      .executeTakeFirst();
    if (inserted === undefined) {
      const existing = await trx
        .selectFrom('commerce.refund_approval_request')
        .select(['id', 'category', 'order_id', 'order_item_id'])
        .where('group_key', '=', r.groupKey)
        .executeTakeFirstOrThrow();
      // the existing request stands (it may already be approved): a different shape under the same key is logged, never thrown
      if (
        existing.category !== r.category ||
        existing.order_id !== r.orderId ||
        existing.order_item_id !== r.orderItemId
      ) {
        this.log({
          event: 'REFUND_REQUEST_KEY_CLASH',
          severity: 'P0',
          groupKey: r.groupKey,
          category: r.category,
        });
      }
      return { id: existing.id, created: false };
    }
    return { id, created: true };
  }

  /** The P1 (P0 for a payment-integrity request) `REFUND_APPROVAL_PENDING` ticket of a request that waits for an approver. */
  async raisePendingIn(
    trx: Trx,
    id: string,
    r: Pick<OpenRefundRequest, 'category' | 'amountCents'>,
  ): Promise<void> {
    await this.incidents.raiseIn(asTxScope(trx), {
      priority: r.category === 'PAYMENT_INTEGRITY' ? 'P0' : 'P1',
      category: 'REFUND_APPROVAL_PENDING',
      dedupeKey: incidentKey('refund-approval', id),
      summary: {
        requestId: id,
        category: r.category,
        amountCents: r.amountCents === null ? null : Number(r.amountCents),
      },
    });
  }
}
