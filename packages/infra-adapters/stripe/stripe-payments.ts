import Stripe from 'stripe';
import {
  PaymentProviderError,
  PaymentUnexpectedStateError,
  type IntentRequest,
  type MintedIntent,
  type PaymentFacts,
  type PaymentIntentStatus,
  type PaymentPort,
  type StripeWebhookEvent,
} from '@prometheus/infra-ports';
import { parseStripeEvent } from './event.js';
import { verifyStripeSignature } from './signature.js';

/**
 * PRODUCTION PaymentPort over the official `stripe` SDK (Estonian OÜ account, SAQ-A Elements, Apple / Google Pay via
 * automatic payment methods). The ONLY file allowed to import the SDK (dependency-cruiser); prod composition only.
 * Every mutating call carries an idempotency key, so a retried workflow step never double-acts at Stripe.
 */
export interface StripePaymentsOptions {
  readonly secretKey: string;
  readonly webhookSecret: string;
  readonly timeoutMs?: number;
}

const STATUSES: ReadonlySet<string> = new Set<PaymentIntentStatus>([
  'requires_payment_method',
  'requires_confirmation',
  'requires_action',
  'processing',
  'requires_capture',
  'canceled',
  'succeeded',
]);

function asStatus(s: string): PaymentIntentStatus {
  if (!STATUSES.has(s)) throw new PaymentProviderError(`unknown PaymentIntent status ${s.slice(0, 40)}`);
  return s as PaymentIntentStatus;
}

export class StripePayments implements PaymentPort {
  private readonly stripe: Stripe;

  constructor(private readonly options: StripePaymentsOptions) {
    if (!options.secretKey.startsWith('sk_')) throw new RangeError('Stripe secret key must start with sk_');
    this.stripe = new Stripe(options.secretKey, {
      timeout: options.timeoutMs ?? 10_000,
      maxNetworkRetries: 2,
      telemetry: false,
    });
  }

  private async vendor<T>(what: string, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (
        error instanceof Stripe.errors.StripeInvalidRequestError &&
        error.code === 'payment_intent_unexpected_state'
      ) {
        throw new PaymentUnexpectedStateError(`${what}: unexpected PaymentIntent state`);
      }
      throw new PaymentProviderError(`${what} failed (${error instanceof Error ? error.name : 'unknown'})`);
    }
  }

  async createOrUpdatePaymentIntent(r: IntentRequest): Promise<MintedIntent> {
    const metadata = { order_id: r.orderId, priced_sha256: r.pricedSha256 };
    const intent = await this.vendor('PaymentIntent upsert', () =>
      r.existingIntentId === undefined
        ? this.stripe.paymentIntents.create(
            {
              amount: Number(r.amountCents),
              currency: 'eur',
              metadata,
              automatic_payment_methods: { enabled: true },
            },
            { idempotencyKey: r.idempotencyKey },
          )
        : this.stripe.paymentIntents.update(
            r.existingIntentId,
            { amount: Number(r.amountCents), metadata },
            { idempotencyKey: r.idempotencyKey },
          ),
    );
    if (intent.client_secret === null) throw new PaymentProviderError('PaymentIntent without client secret');
    return { intentId: intent.id, clientSecret: intent.client_secret };
  }

  async retrievePaymentFacts(intentId: string): Promise<PaymentFacts> {
    const intent = await this.vendor('PaymentIntent lookup', () =>
      this.stripe.paymentIntents.retrieve(intentId, {
        expand: ['latest_charge', 'last_payment_error.payment_method'],
      }),
    );
    const charge = typeof intent.latest_charge === 'object' ? intent.latest_charge : null;
    const card =
      charge?.payment_method_details?.card ?? intent.last_payment_error?.payment_method?.card ?? null;
    return {
      intentId: intent.id,
      status: asStatus(intent.status),
      amountCents: BigInt(intent.amount),
      currency: intent.currency,
      metadataOrderId: intent.metadata['order_id'],
      metadataPricedSha256: intent.metadata['priced_sha256'],
      cardBinCountry: card?.country ?? undefined,
      cardFingerprint: card?.fingerprint ?? undefined,
      payerEmail: charge?.billing_details.email ?? intent.receipt_email ?? undefined,
      amountRefundedCents: BigInt(charge?.amount_refunded ?? 0),
    };
  }

  async retrieveClientSecret(intentId: string): Promise<string> {
    const intent = await this.vendor('PaymentIntent lookup', () =>
      this.stripe.paymentIntents.retrieve(intentId),
    );
    if (intent.client_secret === null) throw new PaymentProviderError('PaymentIntent without client secret');
    return intent.client_secret;
  }

  async cancelPaymentIntent(intentId: string, idempotencyKey: string): Promise<void> {
    await this.vendor('PaymentIntent cancel', () =>
      this.stripe.paymentIntents.cancel(intentId, {}, { idempotencyKey }),
    );
  }

  async refundPaymentIntent(
    intentId: string,
    amountCents: bigint | undefined,
    idempotencyKey: string,
  ): Promise<{ readonly refundId: string }> {
    const refund = await this.vendor('refund', () =>
      this.stripe.refunds.create(
        { payment_intent: intentId, ...(amountCents === undefined ? {} : { amount: Number(amountCents) }) },
        { idempotencyKey },
      ),
    );
    return { refundId: refund.id };
  }

  verifyStripeWebhook(
    rawBody: string,
    signatureHeader: string | undefined,
    nowMs: number,
  ): StripeWebhookEvent | undefined {
    if (!verifyStripeSignature(this.options.webhookSecret, rawBody, signatureHeader, nowMs)) return undefined;
    return parseStripeEvent(rawBody);
  }
}
