/**
 * PaymentPort (ENG-T4 §1): Stripe (Estonian OÜ, SAQ-A Elements) behind a port. Money is integer euro cents (`bigint`).
 * Vendor I/O is untrusted: the core re-checks every fact (amount, currency, order id, priced hash) before acting.
 * Raw client secrets are returned to the caller only, never persisted (ENG-T4 Q7: re-read on idempotent replay).
 */
export type PaymentIntentStatus =
  | 'requires_payment_method'
  | 'requires_confirmation'
  | 'requires_action'
  | 'processing'
  | 'requires_capture'
  | 'canceled'
  | 'succeeded';

export interface PaymentFacts {
  readonly intentId: string;
  readonly status: PaymentIntentStatus;
  readonly amountCents: bigint;
  /** Lower-case ISO 4217 (`eur`). */
  readonly currency: string;
  readonly metadataOrderId: string | undefined;
  readonly metadataPricedSha256: string | undefined;
  /** Issuing country (ISO 3166-1 alpha-2) of the card of the latest charge or failed attempt, when known. */
  readonly cardBinCountry: string | undefined;
  /** Vendor card fingerprint (stable per card number); hashed with a pepper before it is stored. */
  readonly cardFingerprint: string | undefined;
  /** Billing / receipt email the payer entered, when known. */
  readonly payerEmail: string | undefined;
  readonly amountRefundedCents: bigint;
}

export interface IntentRequest {
  readonly orderId: string;
  readonly amountCents: bigint;
  readonly pricedSha256: string;
  /** Present when the order already has an intent: it is updated in place (amount + metadata). */
  readonly existingIntentId: string | undefined;
  /** Vendor idempotency key (e.g. `pi:${order_id}` or `reprice:${order_id}:${hash}`). */
  readonly idempotencyKey: string;
}

export interface MintedIntent {
  readonly intentId: string;
  /** Bearer secret for Stripe Elements: return it to the payer, NEVER store or log it. */
  readonly clientSecret: string;
}

/** A webhook event reduced to the allowlisted facts the core may act on (the raw payload is never stored). */
export interface StripeWebhookEvent {
  readonly id: string;
  readonly type: string;
  readonly createdUnix: number;
  readonly paymentIntentId: string | undefined;
  readonly disputeId: string | undefined;
  readonly declineCode: string | undefined;
  readonly cardBinCountry: string | undefined;
}

export class PaymentProviderError extends Error {
  override readonly name = 'PaymentProviderError';
}

/** The intent is in a state that refuses the operation (e.g. cancel after it just succeeded). */
export class PaymentUnexpectedStateError extends Error {
  override readonly name = 'PaymentUnexpectedStateError';
}

export interface PaymentPort {
  /** Creates (or updates the amount / metadata of) the order's PaymentIntent. @throws PaymentProviderError */
  createOrUpdatePaymentIntent(request: IntentRequest): Promise<MintedIntent>;
  /** @throws PaymentProviderError */
  retrievePaymentFacts(intentId: string): Promise<PaymentFacts>;
  /** ENG-T4 Q7: idempotent replays re-read the client secret here instead of storing it. */
  retrieveClientSecret(intentId: string): Promise<string>;
  /** @throws PaymentUnexpectedStateError when the intent can no longer be canceled; PaymentProviderError otherwise */
  cancelPaymentIntent(intentId: string, idempotencyKey: string): Promise<void>;
  /** Full refund when `amountCents` is undefined. @throws PaymentProviderError */
  refundPaymentIntent(
    intentId: string,
    amountCents: bigint | undefined,
    idempotencyKey: string,
  ): Promise<{ readonly refundId: string }>;
  /**
   * Verifies `Stripe-Signature` (HMAC-SHA256 over `${t}.${rawBody}`, timestamp tolerance) on the RAW body and returns
   * the allowlisted event, or `undefined` when the signature is invalid. Constant-time comparison.
   */
  verifyStripeWebhook(
    rawBody: string,
    signatureHeader: string | undefined,
    nowMs: number,
  ): StripeWebhookEvent | undefined;
}
