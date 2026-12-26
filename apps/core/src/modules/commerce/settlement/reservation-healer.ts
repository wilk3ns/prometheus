import type { ReservationHealStore } from './ports.js';

export interface HealReport {
  readonly healed: number;
  readonly unexplained: number;
}

/**
 * Orphan credit-reservation auto-heal (ENG-T5 section 3.1 item 3, WF-21 `settlementAudit`): a credit head that is still
 * `RESERVED` for an order that can never be paid any more is a leftover of a crash. Two cases are healed
 * deterministically, each in its own `commerceTx` under the H6 lock set, re-checking under the locks:
 *   (a) the order is `CANCELLED`: `credit_release_for_order`;
 *   (b) the order is `FAILED` and a `FULL_REFUND` of ITS PaymentIntent `SUCCEEDED`: `credit_release_after_refund` and the
 *       `CREDIT_EXPIRY` timers of the heads that became available again.
 * Anything else stays RESERVED and pages P1 `CREDIT_RESERVATION_UNEXPLAINED` (once per head per process): a human decides.
 */
export class ReservationHealer {
  private readonly paged = new Set<string>();
  private readonly store: ReservationHealStore;
  private readonly log: (event: Record<string, unknown>) => void;

  constructor(d: {
    readonly log: (event: Record<string, unknown>) => void;
    /** Persistence, built by the composition root. */
    readonly store: ReservationHealStore;
  }) {
    this.store = d.store;
    this.log = d.log;
  }

  async run(): Promise<HealReport> {
    const { store, log } = this;
    let healed = 0;
    let unexplained = 0;
    for await (const orderId of this.orphans()) {
      const outcome = await store.healOrder(orderId, (owners) =>
        log({ event: 'CREDIT_OWNER_MISSING', severity: 'P1', orderId, owners }),
      );
      if (outcome === 'HEALED') {
        healed += 1;
        log({ event: 'CREDIT_RESERVATION_HEALED', severity: 'P2', orderId });
      } else if (outcome === 'UNEXPLAINED') {
        unexplained += 1;
        if (!this.paged.has(orderId)) {
          this.paged.add(orderId);
          log({ event: 'CREDIT_RESERVATION_UNEXPLAINED', severity: 'P1', orderId });
        }
      }
    }
    return { healed, unexplained };
  }

  /** Every orphan, page by page to the end of the scan: an order no run can heal stays in it for good, so a first page alone could hide a healable one behind it. */
  private async *orphans(): AsyncGenerator<string> {
    let page = await this.store.orphanedOrders();
    while (page.length > 0) {
      for (const { orderId } of page) yield orderId;
      page = await this.store.orphanedOrders(page.at(-1));
    }
  }
}
