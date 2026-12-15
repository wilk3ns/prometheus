import { ApiError } from '@prometheus/contracts';
import { PaymentIdempotencyMismatchError } from '@prometheus/infra-ports';
import type { IntentMinter } from '../app/intent-minter.js';
import type { OrderStore } from '../app/ports.js';
import type { IntentConfirmationStore } from './ports.js';

/**
 * "Being confirmed" sweep (founder directive 2026-12-17, point 4). An open order whose PaymentIntent create ended UNKNOWN keeps a
 * `commerce.intent_confirmation` row; each due row replays the SAME deterministic create (Stripe returns the intent it may already
 * have made, which is then adopted onto the order, never orphan-cancelled) with an exponential backoff. The order is closed only when
 *  - the vendor DEFINITELY refuses (the minter closes it),
 *  - the horizon passes: the order's own payment window, and never beyond Stripe's 24 h key retention, or the retry budget is spent
 *    (one P1 `PAYMENT_INTENT_CONFIRMATION_ABANDONED`; an intent Stripe made after all is then cancelled by the orphan sweep),
 * and the row leaves when the order has its intent or is no longer open.
 */
export interface IntentConfirmationDeps {
  readonly store: IntentConfirmationStore;
  readonly orders: Pick<OrderStore, 'findOrder'>;
  readonly minter: Pick<IntentMinter, 'mint' | 'closeOrder'>;
  readonly log: (event: Record<string, unknown>) => void;
}

export const CONFIRM_BACKOFF_BASE_MS = 15_000;
export const CONFIRM_BACKOFF_MAX_MS = 5 * 60_000;
/** Stripe keeps an idempotency key for 24 h; a replay after that could make a SECOND intent. */
export const CONFIRM_HORIZON_MS = 24 * 3_600_000;
export const CONFIRM_MAX_ATTEMPTS = 20;
const LEASE_MS = 60_000;
const BATCH = 20;

export const confirmBackoffMs = (attempts: number): number =>
  Math.min(CONFIRM_BACKOFF_BASE_MS * 2 ** attempts, CONFIRM_BACKOFF_MAX_MS);

export interface IntentConfirmationOutcome {
  readonly adopted: number;
  readonly closed: number;
  readonly retrying: number;
}

export class IntentConfirmationSweep {
  constructor(private readonly d: IntentConfirmationDeps) {}

  async run(now: Date): Promise<IntentConfirmationOutcome> {
    const rows = await this.d.store.claimDue(now, new Date(now.getTime() + LEASE_MS), BATCH);
    let adopted = 0;
    let closed = 0;
    let retrying = 0;
    for (const row of rows) {
      const order = await this.d.orders.findOrder(row.orderId);
      if (
        order === undefined ||
        order.status !== 'PENDING_PAYMENT' ||
        order.providerPaymentIntentId !== null ||
        order.gross === 0n
      ) {
        await this.d.store.clear(row.orderId); // adopted by the payer's retry, closed, or settled: nothing left to confirm
        continue;
      }
      const horizon = Math.min(
        order.paymentWindowExpiresAt.getTime(),
        row.firstUnknownAt.getTime() + CONFIRM_HORIZON_MS,
      );
      if (now.getTime() >= horizon || row.attempts >= CONFIRM_MAX_ATTEMPTS) {
        this.d.log({
          event: 'PAYMENT_INTENT_CONFIRMATION_ABANDONED',
          severity: 'P1',
          orderId: row.orderId,
          attempts: row.attempts,
        });
        await this.d.minter.closeOrder(order);
        await this.d.store.clear(row.orderId);
        closed += 1;
        continue;
      }
      try {
        const out = await this.d.minter.mint(order);
        if (out.kind === 'READY') {
          await this.d.store.clear(row.orderId);
          adopted += 1;
          continue;
        }
      } catch (error) {
        if (error instanceof PaymentIdempotencyMismatchError) {
          // a bug in our key derivation (the minter raised the P0): never re-keyed; the row keeps backing off
        } else if (error instanceof ApiError) {
          // refused (the minter closed the order), the order left the open state, or the vendor read failed: decided or retried below
          const decided = error.code !== 'DEPENDENCY_DEGRADED' || (await this.isDecided(row.orderId));
          if (decided) {
            await this.d.store.clear(row.orderId);
            closed += 1;
            continue;
          }
        } else {
          throw error;
        }
      }
      await this.d.store.backoff(
        row.orderId,
        row.attempts + 1,
        new Date(now.getTime() + confirmBackoffMs(row.attempts + 1)),
      );
      retrying += 1;
    }
    return { adopted, closed, retrying };
  }

  private async isDecided(orderId: string): Promise<boolean> {
    const o = await this.d.orders.findOrder(orderId);
    return o === undefined || o.status !== 'PENDING_PAYMENT';
  }
}
