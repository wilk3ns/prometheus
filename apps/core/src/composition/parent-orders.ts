import { tokenSha256, type OrderStore } from '../modules/commerce/index.js';
import type { ParentOrderPort } from '../modules/fb/index.js';
import type { ParentOrderLookup } from '../modules/tel/index.js';

const PAID_STATES: ReadonlySet<string> = new Set(['PAID', 'PARTIALLY_REFUNDED', 'REFUNDED', 'DISPUTED']);

/**
 * The parent's pay link seen by the two engines that serve a parent without a session (feedback and telemetry). The link token is the parent's
 * capability: it is hashed here (never stored or logged) and only the order's state and owner leave this adapter.
 */
export class CommerceParentOrders implements ParentOrderPort, ParentOrderLookup {
  private orders: Pick<OrderStore, 'findLink' | 'findOrder'> | undefined;

  constructor(private readonly now: () => Date) {}

  /** Commerce is composed after the engines that need it; no request is served before the boot has bound it. */
  bind(orders: Pick<OrderStore, 'findLink' | 'findOrder'>): void {
    this.orders = orders;
  }

  private store(): Pick<OrderStore, 'findLink' | 'findOrder'> {
    if (this.orders === undefined) throw new Error('parent orders used before commerce was composed');
    return this.orders;
  }

  /** Feedback: the order the link belongs to, and whether THE PARENT paid it. */
  async resolve(token: string): Promise<
    | {
        readonly orderId: string;
        readonly applicantId: string;
        readonly paid: boolean;
        readonly open: boolean;
      }
    | undefined
  > {
    const link = await this.store().findLink(tokenSha256(token));
    if (link === undefined) return undefined;
    const order = await this.store().findOrder(link.orderId);
    if (order === undefined || order.applicantId === null) return undefined;
    return {
      orderId: order.id,
      applicantId: order.applicantId,
      paid: order.paidByRole === 'PARENT' && PAID_STATES.has(order.status),
      open:
        order.status === 'PENDING_PARENT' &&
        link.status === 'ACTIVE' &&
        link.expiresAt.getTime() > this.now().getTime(),
    };
  }

  async isOpen(orderId: string): Promise<boolean> {
    const order = await this.store().findOrder(orderId);
    return order?.status === 'PENDING_PARENT';
  }
}
