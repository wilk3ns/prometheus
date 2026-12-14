import Stripe from 'stripe';
import {
  PaymentIdempotencyMismatchError,
  PaymentProviderError,
  PaymentRefusedError,
  PaymentUnexpectedStateError,
  type DisputeFacts,
  type IntentRequest,
  type MintedIntent,
  type IntentSummary,
  type PaymentFacts,
  type PaymentIntentStatus,
  type PaymentPort,
  type RefundFacts,
  type RefundRequest,
  type StripeWebhookEvent,
} from '@prometheus/infra-ports';
import { parseStripeEvent } from './event.js';
import { refundFacts } from './refund-facts.js';
import { mapRefundCreateError, mapRefundLookupError } from './refund-errors.js';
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

/**
 * A create the vendor DEFINITELY refused: a 4xx that is not a timeout (408), a conflict (409: a concurrent request under the
 * same key) or a rate limit (429), and not an idempotency error. Anything else leaves the outcome unknown (retry, same key).
 */
const UNDECIDED_CODES: ReadonlySet<string> = new Set([
  'idempotency_key_in_use',
  'lock_timeout',
  'rate_limit',
]);

export function definiteRefusal(error: unknown): string | undefined {
  if (!(error instanceof Stripe.errors.StripeError) || error instanceof Stripe.errors.StripeIdempotencyError)
    return undefined;
  const status = error.statusCode;
  if (status === undefined || status < 400 || status >= 500 || [408, 409, 429].includes(status))
    return undefined;
  if (error.code !== undefined && UNDECIDED_CODES.has(error.code)) return undefined;
  return error.code ?? `http_${status}`;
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
      if (error instanceof PaymentRefusedError) throw error;
      // same key, other parameters: a bug in our derivation (never retried, never re-keyed)
      if (error instanceof Stripe.errors.StripeIdempotencyError)
        throw new PaymentIdempotencyMismatchError(`${what}: idempotency key reused with other parameters`);
      if (
        error instanceof Stripe.errors.StripeInvalidRequestError &&
        error.code === 'payment_intent_unexpected_state'
      ) {
        throw new PaymentUnexpectedStateError(`${what}: unexpected PaymentIntent state`);
      }
      throw new PaymentProviderError(`${what} failed (${error instanceof Error ? error.name : 'unknown'})`);
    }
  }

  async createPaymentIntent(r: IntentRequest): Promise<MintedIntent> {
    const metadata = { order_id: r.orderId, priced_sha256: r.pricedSha256 };
    const intent = await this.vendor('PaymentIntent create', () =>
      this.stripe.paymentIntents
        .create(
          {
            amount: Number(r.amountCents),
            currency: 'eur',
            metadata,
            // ENG-T4 NEW-3: card only (SDK v23 name of payment_method_types); automatic payment methods stay disabled
            allowed_payment_method_types: ['card'],
            automatic_payment_methods: { enabled: false },
          },
          { idempotencyKey: r.idempotencyKey },
        )
        .catch((error: unknown) => {
          const code = definiteRefusal(error);
          throw code === undefined ? error : new PaymentRefusedError(code);
        }),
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
    const methodType = charge?.payment_method_details?.type;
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
      paymentMethodType: methodType ?? undefined,
    };
  }

  async listIntentsForOrder(orderId: string): Promise<readonly IntentSummary[]> {
    // the id is ours (a UUID); anything else must never reach the vendor's query language
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(orderId))
      throw new PaymentProviderError('PaymentIntent search: malformed order id');
    const found = await this.vendor('PaymentIntent search', () =>
      this.stripe.paymentIntents.search({ query: `metadata['order_id']:'${orderId}'`, limit: 100 }),
    );
    return found.data.map((i) => ({ intentId: i.id, status: asStatus(i.status) }));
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

  /** 15 s timeout and NO automatic network retries on money-moving writes (ENG-T4 §4.4 refund machine). */
  async createRefund(r: RefundRequest): Promise<RefundFacts> {
    let refund: Stripe.Refund;
    try {
      refund = await this.stripe.refunds.create(
        {
          payment_intent: r.paymentIntentId,
          metadata: { obligation_id: r.obligationId },
          ...(r.amountCents === undefined ? {} : { amount: Number(r.amountCents) }),
        },
        { idempotencyKey: r.idempotencyKey, timeout: 15_000, maxNetworkRetries: 0 },
      );
    } catch (error) {
      throw mapRefundCreateError(
        error instanceof Stripe.errors.StripeError
          ? { type: error.type, code: error.code }
          : { type: 'api_connection_error' },
      );
    }
    return refundFacts(refund, r.paymentIntentId);
  }

  async retrieveRefund(refundId: string): Promise<RefundFacts> {
    let refund: Stripe.Refund;
    try {
      refund = await this.stripe.refunds.retrieve(refundId);
    } catch (error) {
      throw mapRefundLookupError(error instanceof Stripe.errors.StripeError ? { code: error.code } : {});
    }
    return refundFacts(refund, undefined);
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

  verifyStripeWebhook(
    rawBody: string,
    signatureHeader: string | undefined,
    nowMs: number,
  ): StripeWebhookEvent | undefined {
    if (!verifyStripeSignature(this.options.webhookSecret, rawBody, signatureHeader, nowMs)) return undefined;
    return parseStripeEvent(rawBody);
  }
}
