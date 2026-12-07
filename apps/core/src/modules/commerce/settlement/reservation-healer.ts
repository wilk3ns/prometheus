import type { Database } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import { KyselyReservationHealStore } from '../infra/settlement/kysely-reservation-heal-store.js';
import type { CommerceRunner } from '../infra/commerce-runner.js';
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
    readonly db: Database;
    readonly runner: Pick<CommerceRunner, 'driver'>;
    readonly ids: IdGen;
    readonly log: (event: Record<string, unknown>) => void;
    /** Injectable persistence; the default is the Kysely adapter over `db`. */
    readonly store?: ReservationHealStore;
  }) {
    this.store = d.store ?? new KyselyReservationHealStore(d.db, d.runner, d.ids);
    this.log = d.log;
  }

  async run(): Promise<HealReport> {
    const { store, log } = this;
    let healed = 0;
    let unexplained = 0;
    for (const orderId of await store.orphanedOrders()) {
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
}
