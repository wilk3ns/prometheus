import type { Database } from '@prometheus/db';
import type { IntentSummary, PaymentPort } from '@prometheus/infra-ports';
import { sql } from 'kysely';

/**
 * Orphan-intent sweep (M-A acceptance, CANCEL_INTENT net). A PaymentIntent is minted BEFORE it is attached to its order
 * (never under L0), so a crash or a lost enqueue between the two can leave an intent that Stripe still lets a payer
 * confirm and that no obligation knows. Once an order has settled (not open any more) the sweep asks the vendor for
 * every intent stamped with the order id (`PaymentPort.listIntentsForOrder`, outside any transaction) and enqueues a
 * durable `CANCEL_INTENT` for each payable intent that is not the attached one. An intent that already succeeded and is
 * not attached is a P0 for a human (the payment path refunds it when its webhook arrives). The order is marked in
 * `commerce.intent_sweep` once it was fully examined, so it costs one vendor search per order, not one per minute.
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
}

export const DEFAULT_ORPHAN_SWEEP = {
  minAgeMs: 15 * 60_000,
  confirmAfterMs: 24 * 3_600_000,
  batch: 20,
} as const;
const LOOKBACK_DAYS = 14;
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
  constructor(private readonly d: OrphanSweepDeps) {}

  async run(now: Date): Promise<OrphanSweepOutcome> {
    const firstCutoff = new Date(now.getTime() - this.d.minAgeMs);
    const confirmCutoff = new Date(now.getTime() - this.d.confirmAfterMs);
    // The order has no closed-at column: `paid_at` for a paid order, else the payment-window end, which is never
    // earlier than the close of an unpaid one (a cart edit closes it sooner, so waiting for the window end is safe).
    const orders = await sql<{ id: string; pi: string | null }>`
      SELECT o.id, o.provider_payment_intent_id AS pi
        FROM commerce."order" o
        LEFT JOIN commerce.intent_sweep s ON s.order_id = o.id
       WHERE o.gross_eur_cents > 0
         AND o.status NOT IN ('PENDING_PAYMENT', 'PENDING_PARENT')
         AND coalesce(o.paid_at, o.payment_window_expires_at) > ${firstCutoff}::timestamptz - ${LOOKBACK_DAYS} * interval '1 day'
         AND ((s.order_id IS NULL AND coalesce(o.paid_at, o.payment_window_expires_at) < ${firstCutoff})
           OR (s.passes = 1 AND coalesce(o.paid_at, o.payment_window_expires_at) < ${confirmCutoff}))
       ORDER BY coalesce(o.paid_at, o.payment_window_expires_at)
       LIMIT ${this.d.batch}`.execute(this.d.db);
    let swept = 0;
    let cancels = 0;
    const kicks: string[] = [];
    for (const o of orders.rows) {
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
            undecided = true; // it may still succeed or fail: look again next sweep
          } else if (i.status === 'succeeded') {
            this.d.log({
              event: 'ORPHAN_INTENT_SUCCEEDED',
              severity: 'P0',
              orderId: o.id,
              intentId: i.intentId,
            });
          }
        }
        if (undecided) continue;
        await sql`INSERT INTO commerce.intent_sweep (order_id, passes, intents_found, intents_cancelled)
                  VALUES (${o.id}::uuid, 1, ${intents.length}, ${enqueued})
                  ON CONFLICT (order_id) DO UPDATE
                     SET passes = 2, examined_at = now(),
                         intents_found = EXCLUDED.intents_found,
                         intents_cancelled = commerce.intent_sweep.intents_cancelled + EXCLUDED.intents_cancelled
                   WHERE commerce.intent_sweep.passes = 1`.execute(this.d.db);
        swept += 1;
        cancels += enqueued;
        if (enqueued > 0)
          this.d.log({ event: 'ORPHAN_INTENTS_FOUND', severity: 'P1', orderId: o.id, count: enqueued });
      } catch (error) {
        // vendor outage or enqueue failure: the order stays unmarked and is examined again on the next sweep
        this.d.log({
          event: 'ORPHAN_SWEEP_ORDER_FAILED',
          severity: 'P2',
          orderId: o.id,
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
    }
    if (kicks.length > 0) await this.d.kick(kicks).catch(() => undefined);
    return { ordersSwept: swept, cancelsEnqueued: cancels };
  }
}
