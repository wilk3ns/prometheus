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
  /** Payment method type of the charge (`card`), or `undefined` when the vendor has not reported one yet (Transient). */
  readonly paymentMethodType: string | undefined;
}

/** One PaymentIntent the vendor holds for an order (found by the `order_id` metadata we stamp at creation). */
export interface IntentSummary {
  readonly intentId: string;
  readonly status: PaymentIntentStatus;
}

export interface IntentRequest {
  readonly orderId: string;
  readonly amountCents: bigint;
  readonly pricedSha256: string;
  /** Vendor idempotency key (`pi-create:${order_id}:${price hash 16}:${attempt}`). */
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
  /** `re_...` of refund.created / updated / failed. */
  readonly refundId: string | undefined;
  /** `metadata.obligation_id` of a refund event (set by our createRefund), when present. */
  readonly refundObligationId: string | undefined;
  /** Dispute lifecycle status of charge.dispute.* events (`needs_response`, `won`, `warning_closed`, ...). */
  readonly disputeStatus: string | undefined;
  readonly disputeAmountCents: bigint | undefined;
  /** `metadata.order_id` carried by the event object itself (a PaymentIntent event), when present. */
  readonly metadataOrderId: string | undefined;
}

export type RefundStatus = 'pending' | 'requires_action' | 'succeeded' | 'failed' | 'canceled';

export interface RefundFacts {
  readonly refundId: string;
  readonly paymentIntentId: string;
  readonly status: RefundStatus;
  readonly amountCents: bigint;
  /** `metadata.obligation_id` we stamped on the refund (adoption key for a lost create response). */
  readonly obligationId: string | undefined;
  /** Stripe `failure_reason` of a failed refund (`expired_or_canceled_card`, ...), when the vendor reports one. */
  readonly failureReason?: string | undefined;
}

export interface DisputeFacts {
  readonly disputeId: string;
  readonly paymentIntentId: string;
  readonly status: string;
  readonly amountCents: bigint;
}

export interface RefundRequest {
  readonly paymentIntentId: string;
  /** Full refund when undefined. */
  readonly amountCents: bigint | undefined;
  readonly obligationId: string;
  /** `refund:${obligation_id}:a0` (Q3: a failed refund is never re-created under a new key). */
  readonly idempotencyKey: string;
}

/** TRANSIENT: the vendor could not be reached or answered with a retryable error. `accountWide`: a key / balance /
 *  permission problem that affects every refund (the obligation re-arms; one throttled P0 tells ops). */
export class PaymentProviderError extends Error {
  override readonly name = 'PaymentProviderError';
  constructor(
    message: string,
    readonly accountWide: boolean = false,
  ) {
    super(message);
  }
}

/** PERMANENT_REJECTED: the vendor refuses this refund for good (never retried; a human takes over). */
export class PaymentRejectedError extends Error {
  override readonly name = 'PaymentRejectedError';
  constructor(
    readonly vendorCode: string,
    readonly kind: 'REJECTED' | 'DISPUTED',
  ) {
    super(`rejected: ${vendorCode}`);
  }
}

/** ALREADY_DONE: the intent / refund is no longer in the state we assumed. The caller RE-READS; it never settles
 *  from this error code alone. */
export class PaymentStateChangedError extends Error {
  override readonly name = 'PaymentStateChangedError';
  constructor(readonly vendorCode: string) {
    super(`state changed: ${vendorCode}`);
  }
}

/**
 * Stripe refused a request because its idempotency key was already used with DIFFERENT parameters. It is a bug alarm in
 * our key derivation, never a transient fault: it is not retried and never answered with a new key.
 */
export class PaymentIdempotencyMismatchError extends Error {
  override readonly name = 'PaymentIdempotencyMismatchError';
}

/**
 * DEFINITE refusal of a PaymentIntent create: the vendor read the request and answered with a client error that is not a
 * conflict, a timeout, a rate limit or an idempotency error (a bad amount, a revoked key, ...). Nothing was created, so
 * the caller may close the order. Every OTHER failure of a create (timeout, 5xx, connection, 408/409/429) is
 * {@link PaymentProviderError}: the outcome is UNKNOWN and the same request is retried under the same key.
 */
export class PaymentRefusedError extends Error {
  override readonly name = 'PaymentRefusedError';
  constructor(readonly vendorCode: string) {
    super(`refused: ${vendorCode}`);
  }
}

/** The intent is in a state that refuses the operation (e.g. cancel after it just succeeded). */
export class PaymentUnexpectedStateError extends Error {
  override readonly name = 'PaymentUnexpectedStateError';
}

/**
 * The read-only face of the payment vendor (H-2): the two list calls the settlement resolver's rules need, served by a Stripe RESTRICTED key (Disputes: read, Refunds: read) in the
 * ops-api process, which holds neither the full secret key nor the webhook signing secret. A process that only needs facts never receives a port that can move money.
 */
export type PaymentReadPort = Pick<PaymentPort, 'listDisputes' | 'listRefunds'>;

export interface PaymentPort {
  /**
   * Card-only PaymentIntent (`payment_method_types: ['card']`, no automatic payment methods). The same idempotency key
   * with the same parameters replays the one intent for 24 h.
   * @throws PaymentRefusedError (definite: nothing created) | PaymentIdempotencyMismatchError | PaymentProviderError (unknown outcome: retry the SAME key)
   */
  createPaymentIntent(request: IntentRequest): Promise<MintedIntent>;
  /** @throws PaymentProviderError */
  retrievePaymentFacts(intentId: string): Promise<PaymentFacts>;
  /**
   * Every PaymentIntent whose `metadata.order_id` is `orderId`, including ones we never attached (the orphan-intent sweep).
   * The vendor's search index lags by up to a minute: callers only ask about orders that settled minutes ago.
   * @throws PaymentProviderError
   */
  listIntentsForOrder(orderId: string): Promise<readonly IntentSummary[]>;
  /** ENG-T4 Q7: idempotent replays re-read the client secret here instead of storing it. */
  retrieveClientSecret(intentId: string): Promise<string>;
  /** @throws PaymentUnexpectedStateError when the intent can no longer be canceled; PaymentProviderError otherwise */
  cancelPaymentIntent(intentId: string, idempotencyKey: string): Promise<void>;
  /** Timeout 15 s, no automatic network retries. @throws PaymentRejectedError | PaymentStateChangedError | PaymentProviderError */
  createRefund(request: RefundRequest): Promise<RefundFacts>;
  /** @throws PaymentProviderError */
  retrieveRefund(refundId: string): Promise<RefundFacts>;
  /** Every refund of the intent (adoption by `metadata.obligation_id`, `rem` computation). @throws PaymentProviderError */
  listRefunds(intentId: string): Promise<readonly RefundFacts[]>;
  /** @throws PaymentProviderError */
  listDisputes(intentId: string): Promise<readonly DisputeFacts[]>;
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
