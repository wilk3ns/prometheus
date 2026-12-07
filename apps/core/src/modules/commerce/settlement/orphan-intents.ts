import type { Database } from '@prometheus/db';
import type { IntentSummary, PaymentPort } from '@prometheus/infra-ports';
import { KyselyOrphanIntentStore } from '../infra/settlement/kysely-orphan-intent-store.js';
import type { OrphanIntentStore } from './ports.js';

/**
 * Orphan-intent sweep (M-A acceptance, CANCEL_INTENT net). A PaymentIntent is minted BEFORE it is attached to its order
 * (never under L0), so a crash or a lost enqueue between the two can leave an intent that Stripe still lets a payer
 * confirm and that no obligation knows. Once an order has settled (not open any more) the sweep asks the vendor for
 * every intent stamped with the order id (`PaymentPort.listIntentsForOrder`, outside any transaction) and enqueues a
 * durable `CANCEL_INTENT` for each payable intent that is not the attached one. An intent that already succeeded and is
 * not attached is a P0 for a human, paged once per (order, intent) (the payment path refunds it when its webhook
 * arrives). The order is marked in `commerce.intent_sweep` once it was fully examined, so it costs one vendor search per
 * order, not one per minute.
 *
 * Concurrency and backoff (`commerce.intent_sweep_claim`): before the vendor search an order is CLAIMED with a lease, so
 * two overlapping ticks or two replicas never examine the same order (the 24 h confirming pass cannot be reached early
 * by a second racer). A failed or undecided order keeps its row as an exponential BACKOFF (attempts, next_try_at) and
 * leaves the head of the queue; one P1 `ORPHAN_SWEEP_STUCK` is raised when it reaches {@link STUCK_AFTER_ATTEMPTS}.
 */
export interface OrphanSweepDeps {
  readonly db: Database;
  readonly vendor: Pick<PaymentPort, 'listIntentsForOrder'>;
  /** Durable `CANCEL_INTENT` enqueue (the reserved-lane writer of the order store); returns the obligation id. */
  readonly enqueueCancel: (orderId: string, intentId: string) => Promise<string>;
  readonly kick: (obligationIds: readonly string[]) => Promise<void>;
  readonly log: (event: Record<string, unknown>) => void;
  /** First pass: this long after the order left the open state (the search index lags, a mint may be in flight). */
  readonly minAgeMs: number;
  /** Confirming second pass: this long after the order left the open state. */
  readonly confirmAfterMs: number;
  readonly batch: number;
  /** Injectable persistence; the default is the Kysely adapter over `db`. */
  readonly store?: OrphanIntentStore;
}

export const DEFAULT_ORPHAN_SWEEP = {
  minAgeMs: 15 * 60_000,
  confirmAfterMs: 24 * 3_600_000,
  batch: 20,
} as const;
const LOOKBACK_DAYS = 14;
const CLAIM_LEASE_MS = 5 * 60_000;
const BACKOFF_BASE_MS = 2 * 60_000;
const BACKOFF_MAX_MS = 6 * 3_600_000;
/** One alert once an order has been tried this often without being decided. */
export const STUCK_AFTER_ATTEMPTS = 5;
const PAYABLE: ReadonlySet<IntentSummary['status']> = new Set([
  'requires_payment_method',
  'requires_confirmation',
  'requires_action',
  'requires_capture',
]);

export interface OrphanSweepOutcome {
  readonly ordersSwept: number;
  readonly cancelsEnqueued: number;
}

export class OrphanIntentSweep {
  private readonly store: OrphanIntentStore;

  constructor(private readonly d: OrphanSweepDeps) {
    this.store = d.store ?? new KyselyOrphanIntentStore(d.db);
  }

  async run(now: Date): Promise<OrphanSweepOutcome> {
    const firstCutoff = new Date(now.getTime() - this.d.minAgeMs);
    const confirmCutoff = new Date(now.getTime() - this.d.confirmAfterMs);
    const orders = await this.store.candidates({
      now,
      firstCutoff,
      confirmCutoff,
      minAgeMs: this.d.minAgeMs,
      confirmAfterMs: this.d.confirmAfterMs,
      batch: this.d.batch,
      lookbackDays: LOOKBACK_DAYS,
    });
    let swept = 0;
    let cancels = 0;
    const kicks: string[] = [];
    for (const o of orders) {
      const attempts = await this.claim(o.id, now);
      if (attempts === undefined) continue; // another sweeper holds the order
      try {
        const intents = await this.d.vendor.listIntentsForOrder(o.id);
        let enqueued = 0;
        let undecided = false;
        for (const i of intents) {
          if (i.intentId === o.pi) continue;
          if (PAYABLE.has(i.status)) {
            kicks.push(await this.d.enqueueCancel(o.id, i.intentId));
            enqueued += 1;
          } else if (i.status === 'processing') {
            undecided = true; // it may still succeed or fail: look again after the backoff
          } else if (i.status === 'succeeded' && (await this.store.firstPage(o.id, i.intentId))) {
            this.d.log({
              event: 'ORPHAN_INTENT_SUCCEEDED',
              severity: 'P0',
              orderId: o.id,
              intentId: i.intentId,
            });
          }
        }
        if (undecided) {
          await this.backoff(o.id, attempts, now);
          continue;
        }
        await this.store.recordExamined({
          orderId: o.id,
          now,
          intentsFound: intents.length,
          intentsCancelled: enqueued,
          confirmAfterMs: this.d.confirmAfterMs,
          minAgeMs: this.d.minAgeMs,
        });
        swept += 1;
        cancels += enqueued;
        if (enqueued > 0)
          this.d.log({ event: 'ORPHAN_INTENTS_FOUND', severity: 'P1', orderId: o.id, count: enqueued });
      } catch (error) {
        // vendor outage or enqueue failure: the order backs off and is examined again later
        this.d.log({
          event: 'ORPHAN_SWEEP_ORDER_FAILED',
          severity: 'P2',
          orderId: o.id,
          error: error instanceof Error ? error.name : 'unknown',
        });
        await this.backoff(o.id, attempts, now).catch(() => undefined);
      }
    }
    if (kicks.length > 0) await this.d.kick(kicks).catch(() => undefined);
    return { ordersSwept: swept, cancelsEnqueued: cancels };
  }

  /** Takes the per-order lease; the attempts so far, or `undefined` when another sweeper holds a live lease. */
  private claim(orderId: string, now: Date): Promise<number | undefined> {
    return this.store.claim(orderId, now, new Date(now.getTime() + CLAIM_LEASE_MS));
  }

  /** Exponential backoff (2 min doubling, capped at 6 h); one P1 when the order reaches the stuck threshold. */
  private async backoff(orderId: string, attempts: number, now: Date): Promise<void> {
    const next = attempts + 1;
    const delay = Math.min(BACKOFF_BASE_MS * 2 ** attempts, BACKOFF_MAX_MS);
    await this.store.backoff(orderId, next, new Date(now.getTime() + delay));
    if (next === STUCK_AFTER_ATTEMPTS)
      this.d.log({ event: 'ORPHAN_SWEEP_STUCK', severity: 'P1', orderId, attempts: next });
  }
}
