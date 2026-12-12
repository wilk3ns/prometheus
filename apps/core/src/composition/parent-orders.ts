import { tokenSha256, type OrderStore } from '../modules/commerce/index.js';
import type { ParentOrderPort } from '../modules/fb/index.js';
import type { ParentOrderLookup } from '../modules/tel/index.js';

const PAID_STATES: ReadonlySet<string> = new Set(['PAID', 'PARTIALLY_REFUNDED', 'REFUNDED', 'DISPUTED']);

/**
 * The parent's pay link seen by the two engines that serve a parent without a session (feedback and telemetry). The link token is the parent's
 * capability: it is hashed here (never stored or logged) and only the order's state and owner leave this adapter.
 */
export class CommerceParentOrders implements ParentOrderPort, ParentOrderLookup {
  private orders: Pick<OrderStore, 'findLink' | 'findLinkById' | 'findOrder'> | undefined;

  constructor(private readonly now: () => Date) {}

  /** Commerce is composed after the engines that need it; no request is served before the boot has bound it. */
  bind(orders: Pick<OrderStore, 'findLink' | 'findLinkById' | 'findOrder'>): void {
    this.orders = orders;
  }

  private store(): Pick<OrderStore, 'findLink' | 'findLinkById' | 'findOrder'> {
    if (this.orders === undefined) throw new Error('parent orders used before commerce was composed');
    return this.orders;
  }

  /** Feedback and telemetry: the order the link belongs to, and what state the order and the link are in. */
  async resolve(token: string): Promise<
    | {
        readonly orderId: string;
        readonly linkId: string;
        readonly linkExpiresAt: Date;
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
      linkId: link.linkId,
      linkExpiresAt: link.expiresAt,
      applicantId: order.applicantId,
      paid: order.paidByRole === 'PARENT' && PAID_STATES.has(order.status),
      open: this.isLiveState(order.status, link),
    };
  }

  private isLiveState(
    orderStatus: string,
    link: { readonly status: string; readonly expiresAt: Date },
  ): boolean {
    return (
      orderStatus === 'PENDING_PARENT' &&
      link.status === 'ACTIVE' &&
      link.expiresAt.getTime() > this.now().getTime()
    );
  }

  /** Telemetry: is THIS link still the live link of its order (a regenerated link revokes the old one while the order stays PENDING_PARENT)? */
  async isLive(orderId: string, linkId: string): Promise<boolean> {
    const order = await this.store().findOrder(orderId);
    if (order === undefined) return false;
    const link = await this.store().findLinkById(linkId);
    return link !== undefined && link.orderId === orderId && this.isLiveState(order.status, link);
  }
}
