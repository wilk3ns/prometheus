import Stripe from 'stripe';
import {
  PaymentProviderError,
  type DisputeFacts,
  type PaymentReadPort,
  type RefundFacts,
} from '@prometheus/infra-ports';
import { refundFacts } from './refund-facts.js';

/**
 * The READ-ONLY PaymentPort of the ops-api process (H-2, ADR-020 threat model): the settlement resolver's two vendor facts, over a Stripe RESTRICTED key (`rk_`, Disputes: read and
 * Refunds: read). It cannot create or cancel anything and holds no webhook signing secret, so a foothold in the ops-api yields no forged payment event and no refund that bypasses
 * `refund_approve_core`. A full secret key (`sk_`) is refused at construction: the process must never be handed more than it reads with. The SDK import stays in this folder.
 */
export interface StripeReadPaymentsOptions {
  readonly restrictedKey: string;
  readonly timeoutMs?: number;
}

export class StripeReadPayments implements PaymentReadPort {
  private readonly stripe: Stripe;

  constructor(options: StripeReadPaymentsOptions) {
    if (!options.restrictedKey.startsWith('rk_'))
      throw new RangeError('the ops-api reads Stripe with a restricted key (rk_), never a secret key');
    // one attempt, bounded: a dispute-day latency spike answers 503, it does not queue
    this.stripe = new Stripe(options.restrictedKey, {
      timeout: options.timeoutMs ?? 5_000,
      maxNetworkRetries: 0,
      telemetry: false,
    });
  }

  private async vendor<T>(what: string, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      throw new PaymentProviderError(`${what} failed (${error instanceof Error ? error.name : 'unknown'})`);
    }
  }

  async listRefunds(intentId: string): Promise<readonly RefundFacts[]> {
    const list = await this.vendor('refund list', () =>
      this.stripe.refunds.list({ payment_intent: intentId, limit: 100 }),
    );
    return list.data.map((r) => refundFacts(r, intentId));
  }

  async listDisputes(intentId: string): Promise<readonly DisputeFacts[]> {
    const list = await this.vendor('dispute list', () =>
      this.stripe.disputes.list({ payment_intent: intentId, limit: 100 }),
    );
    return list.data.map((d) => ({
      disputeId: d.id,
      paymentIntentId: intentId,
      status: d.status,
      amountCents: BigInt(d.amount),
    }));
  }
}
