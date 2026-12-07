import { ApiError } from '@prometheus/contracts';
import type { Database } from '@prometheus/db';
import type { PaymentFacts, PaymentPort, StripeWebhookEvent } from '@prometheus/infra-ports';
import type { ObligationWriter } from '../infra/obligation-store.js';
import { KyselyWebhookStore } from '../infra/settlement/kysely-webhook-store.js';
import type { WebhookResult, WebhookStore } from './ports.js';

export type { WebhookResult } from './ports.js';

/**
 * `POST /api/v1/webhooks/stripe` (ENG-T4 §4.4 `T-EVENT`): signature on the RAW body first (401 otherwise), then ONE
 * `DEFAULT` transaction OUTSIDE L0 that dedupes the event (`commerce.stripe_event`) and enqueues or nudges the
 * obligation it implies, together; the work itself happens after the commit (inline kick, bounded wait) and, if the
 * process dies, in the driver. The only lock it takes is L2 (`FOR UPDATE`) on an order it resolved: never L1 (M-12).
 * A dispute whose order cannot be resolved from the database is resolved from the vendor BEFORE the transaction (F-7);
 * a vendor error there answers 503 with nothing recorded, so Stripe retries.
 */
export interface WebhookDeps {
  readonly db: Database;
  readonly vendor: PaymentPort;
  readonly writer: ObligationWriter;
  readonly log: (event: Record<string, unknown>) => void;
  readonly nowMs: () => number;
  /** Runs the freshly enqueued obligations now (best effort). */
  readonly kick: (obligationIds: readonly string[]) => Promise<void>;
  /** Upper bound on how long the HTTP answer waits for the inline kick. */
  readonly awaitMs: number;
  /** Injectable persistence; the default is the Kysely adapter over `db` + `writer`. */
  readonly store?: WebhookStore;
}

export class StripeWebhooks {
  private readonly store: WebhookStore;

  constructor(private readonly d: WebhookDeps) {
    this.store = d.store ?? new KyselyWebhookStore(d.db, d.writer, d.log);
  }

  async handle(rawBody: string, signature: string | undefined): Promise<WebhookResult> {
    const event = this.d.vendor.verifyStripeWebhook(rawBody, signature, this.d.nowMs());
    if (event === undefined) throw new ApiError('WEBHOOK_SIGNATURE_INVALID');
    const prefetched = await this.prefetchDisputeFacts(event);
    const { result, kicks } = await this.store.record(event, prefetched);
    if (kicks.length > 0) await this.kickBounded(kicks);
    return result;
  }

  private async kickBounded(ids: readonly string[]): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.d.awaitMs);
      timer.unref();
    });
    try {
      await Promise.race([this.d.kick(ids).catch(() => undefined), bound]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** F-7: for `charge.dispute.*` the vendor's facts are read BEFORE the transaction when the DB cannot resolve the order. */
  private async prefetchDisputeFacts(event: StripeWebhookEvent): Promise<PaymentFacts | undefined> {
    if (!event.type.startsWith('charge.dispute.') || event.paymentIntentId === undefined) return undefined;
    if (await this.store.disputeOrderKnown(event)) return undefined;
    try {
      return await this.d.vendor.retrievePaymentFacts(event.paymentIntentId);
    } catch {
      throw new ApiError('SERVICE_UNAVAILABLE', 'vendor lookup failed; retry', { retryAfterSeconds: 3 });
    }
  }
}
