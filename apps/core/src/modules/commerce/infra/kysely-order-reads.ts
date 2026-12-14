import type { Database } from '@prometheus/db';
import { sql } from 'kysely';
import type { FailedConfirm, OrderLinkRow, OrderReadPort, OrderView } from '../app/ports.js';
import type { ProgramHold } from '../domain/purchase-holds.js';
import { OPEN_ORDER_STATUSES } from '../domain/rules.js';
import { readHoldsIn } from './order-holds.js';
import { loadOrder } from './order-views.js';

/** Orders that are settled (money was taken for them): what the order list shows beside the open ones. */
const SETTLED_STATUSES = ['PAID', 'PARTIALLY_REFUNDED', 'DISPUTED', 'REFUNDED'] as const;

/**
 * The student's read side of commerce (ENG-T7 M-Q): the order list, the live state of parent links, the programme holds and the vendor's failed-confirmation events. Plain reads over the app_core
 * connection, never inside the L0 unit of work (they move no money), always scoped by the applicant.
 */
export class KyselyOrderReads implements OrderReadPort {
  constructor(private readonly db: Database) {}

  holds(applicantId: string): Promise<ProgramHold[]> {
    return readHoldsIn(this.db, applicantId);
  }

  async listOrders(applicantId: string, settledLimit: number): Promise<OrderView[]> {
    const open = await this.db
      .selectFrom('commerce.order')
      .select('id')
      .where('applicant_id', '=', applicantId)
      .where('status', 'in', [...OPEN_ORDER_STATUSES])
      .orderBy('created_at', 'desc')
      .orderBy('id')
      .execute();
    const settled = await this.db
      .selectFrom('commerce.order')
      .select('id')
      .where('applicant_id', '=', applicantId)
      .where('status', 'in', [...SETTLED_STATUSES])
      .orderBy('created_at', 'desc')
      .orderBy('id')
      .limit(settledLimit)
      .execute();
    const out: OrderView[] = [];
    for (const { id } of [...open, ...settled]) {
      const order = await loadOrder(this.db, id);
      if (order !== undefined) out.push(order);
    }
    return out;
  }

  async latestLinks(orderIds: readonly string[]): Promise<ReadonlyMap<string, OrderLinkRow>> {
    if (orderIds.length === 0) return new Map();
    const { rows } = await sql<{
      order_id: string;
      status: OrderLinkRow['status'];
      created_at: Date;
      expires_at: Date;
    }>`SELECT DISTINCT ON (order_id) order_id, status, created_at, expires_at
         FROM commerce.parent_pay_link
        WHERE order_id = ANY (${[...orderIds]}::uuid[])
        ORDER BY order_id, created_at DESC`.execute(this.db);
    return new Map(
      rows.map((r) => [
        r.order_id,
        { orderId: r.order_id, status: r.status, createdAt: r.created_at, expiresAt: r.expires_at },
      ]),
    );
  }

  async failedConfirms(applicantId: string, since: Date): Promise<FailedConfirm[]> {
    const { rows } = await sql<{ order_id: string; received_at: Date }>`
      SELECT o.id AS order_id, e.received_at
        FROM commerce.stripe_event e
        JOIN commerce."order" o ON o.provider_payment_intent_id = (e.payload_allowlisted ->> 'payment_intent')
       WHERE e.event_type = 'payment_intent.payment_failed' AND e.received_at > ${since} AND o.applicant_id = ${applicantId}::uuid
       ORDER BY e.received_at`.execute(this.db);
    return rows.map((r) => ({ orderId: r.order_id, receivedAt: r.received_at }));
  }
}
