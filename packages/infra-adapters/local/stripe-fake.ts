import { mapRefundCreateError } from '../stripe/refund-errors.js';
import { randomBytes } from 'node:crypto';
import {
  PaymentProviderError,
  PaymentRefusedError,
  PaymentIdempotencyMismatchError,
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
  type RefundStatus,
  type StripeWebhookEvent,
} from '@prometheus/infra-ports';
import { parseStripeEvent } from '../stripe/event.js';
import { signStripePayload, verifyStripeSignature } from '../stripe/signature.js';

/**
 * LOCAL ONLY: deterministic, stateful stand-in for Stripe behind PaymentPort (ENG-T4 §1 `stripe-fake`). It follows
 * the PaymentIntent state machine the core relies on, honours vendor idempotency keys, and signs webhook events
 * with the REAL `Stripe-Signature` HMAC scheme (verification is the prod code path: `stripe/signature.ts`,
 * `stripe/event.ts`). Never reachable from the prod composition (dependency-cruiser).
 *
 * Drivers for tests and the dev routes: `confirm` (the payer submits Elements: succeeded / processing /
 * requires_action / declined, with a card country + fingerprint), `settleProcessing`, `raceSucceedOnCancel` (the
 * intent succeeds at the vendor just before our cancel lands: branch (d)), `signedEvent` / `signedDispute`.
 */
interface FakeIntent {
  readonly id: string;
  readonly clientSecret: string;
  amount: bigint;
  metadata: { order_id: string; priced_sha256: string };
  status: PaymentIntentStatus;
  card: { country: string; fingerprint: string } | undefined;
  payerEmail: string | undefined;
  declineCode: string | undefined;
  /** Refunded cents (pending and succeeded refunds count: Stripe reserves the amount). */
  refunded: bigint;
  /** What `retrievePaymentFacts` reports as the payment method (`undefined` = vendor has not reported one). */
  paymentMethodType: string | undefined;
}

/** A scripted `refunds.create` failure: transient outage, response lost after the vendor acted, or a Stripe error. */
export type RefundFailure =
  'error' | 'lost-response' | { readonly stripe: { readonly type: string; readonly code?: string } };

interface FakeRefund {
  id: string;
  intentId: string;
  amount: bigint;
  status: RefundStatus;
  obligationId: string | undefined;
  failureReason?: string | undefined;
}

interface FakeDispute {
  id: string;
  intentId: string;
  status: string;
  amount: bigint;
}

export interface FakeConfirmation {
  readonly outcome: 'succeeded' | 'processing' | 'requires_action' | 'declined';
  readonly cardCountry?: string;
  readonly cardFingerprint?: string;
  readonly payerEmail?: string;
  readonly declineCode?: string;
  /** `none`: the vendor does not report a payment method yet (Transient). Default `card`. */
  readonly paymentMethodType?: string;
}

export interface SignedStripeEvent {
  readonly rawBody: string;
  readonly signature: string;
}

const hex = (n: number) => randomBytes(n).toString('hex');

export class StripeFake implements PaymentPort {
  /** Every refund create the vendor accepted (idempotent replays are not repeated). */
  readonly refunds: Array<{ intentId: string; amount: bigint; idempotencyKey: string; refundId: string }> =
    [];
  /** Every createRefund call (including idempotent replays and failures): lets tests count vendor writes. */
  readonly refundCalls: RefundRequest[] = [];
  private readonly refundById = new Map<string, FakeRefund>();
  private readonly disputes = new Map<string, FakeDispute>();
  private refundFailures: RefundFailure[] = [];
  private nextRefundFailureReason: string | undefined;
  private nextRefundStatus: RefundStatus = 'succeeded';
  private listFailures = 0;
  /** Every cancel attempt: the intent and the idempotency key the core sent. */
  readonly cancels: Array<{ intentId: string; idempotencyKey: string }> = [];
  private readonly intents = new Map<string, FakeIntent>();
  private readonly byKey = new Map<string, unknown>();
  private readonly raceOnCancel = new Set<string>();
  private failCreates = 0;
  private refuseCreates = 0;
  private lostCreates = 0;
  /** Every createPaymentIntent call (replays and failures included): the key and parameters the core sent. */
  readonly createCalls: IntentRequest[] = [];
  private readonly paramsByKey = new Map<string, string>();

  constructor(private readonly webhookSecret: string) {}

  private intent(id: string): FakeIntent {
    const i = this.intents.get(id);
    if (i === undefined) throw new PaymentProviderError(`stripe-fake: no such PaymentIntent ${id}`);
    return i;
  }

  private once<T>(key: string, work: () => T): T {
    if (this.byKey.has(key)) return this.byKey.get(key) as T;
    const out = work();
    this.byKey.set(key, out);
    return out;
  }

  failNextCreates(count: number): void {
    this.failCreates = count;
  }

  /** The next N creates are DEFINITELY refused (a 4xx): nothing is created. */
  refuseNextCreates(count: number): void {
    this.refuseCreates = count;
  }

  /** The next N creates reach the vendor and succeed there, but the response is lost (timeout after the action). */
  loseNextCreateResponses(count: number): void {
    this.lostCreates = count;
  }

  createPaymentIntent(r: IntentRequest): Promise<MintedIntent> {
    this.createCalls.push(r);
    // Stripe: the same key with other parameters is an error (idempotency_error), never a second intent
    const params = `${r.orderId}|${r.amountCents}|${r.pricedSha256}`;
    const seen = this.paramsByKey.get(r.idempotencyKey);
    if (seen !== undefined && seen !== params)
      return Promise.reject(
        new PaymentIdempotencyMismatchError('stripe-fake: idempotency key reused with other parameters'),
      );
    this.paramsByKey.set(r.idempotencyKey, params);
    if (this.refuseCreates > 0) {
      this.refuseCreates -= 1;
      return Promise.reject(new PaymentRefusedError('amount_too_small'));
    }
    if (this.failCreates > 0) {
      this.failCreates -= 1;
      return Promise.reject(new PaymentProviderError('stripe-fake: simulated outage'));
    }
    try {
      const minted = this.once(`create:${r.idempotencyKey}`, () => {
        const id = `pi_fake_${hex(12)}`;
        const created: FakeIntent = {
          id,
          clientSecret: `${id}_secret_${hex(12)}`,
          amount: r.amountCents,
          metadata: { order_id: r.orderId, priced_sha256: r.pricedSha256 },
          status: 'requires_payment_method',
          card: undefined,
          payerEmail: undefined,
          declineCode: undefined,
          refunded: 0n,
          paymentMethodType: undefined,
        };
        this.intents.set(id, created);
        return { intentId: id, clientSecret: created.clientSecret };
      });
      if (this.lostCreates > 0) {
        this.lostCreates -= 1;
        return Promise.reject(new PaymentProviderError('stripe-fake: response lost after the vendor acted'));
      }
      return Promise.resolve(minted);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new PaymentProviderError('stripe-fake'));
    }
  }

  retrievePaymentFacts(intentId: string): Promise<PaymentFacts> {
    try {
      const i = this.intent(intentId);
      return Promise.resolve({
        intentId: i.id,
        status: i.status,
        amountCents: i.amount,
        currency: 'eur',
        metadataOrderId: i.metadata.order_id,
        metadataPricedSha256: i.metadata.priced_sha256,
        cardBinCountry: i.card?.country,
        cardFingerprint: i.card?.fingerprint,
        payerEmail: i.payerEmail,
        amountRefundedCents: i.refunded,
        paymentMethodType: i.paymentMethodType,
      });
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new PaymentProviderError('stripe-fake'));
    }
  }

  listIntentsForOrder(orderId: string): Promise<readonly IntentSummary[]> {
    return Promise.resolve(
      [...this.intents.values()]
        .filter((i) => i.metadata.order_id === orderId)
        .map((i) => ({ intentId: i.id, status: i.status })),
    );
  }

  retrieveClientSecret(intentId: string): Promise<string> {
    try {
      return Promise.resolve(this.intent(intentId).clientSecret);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new PaymentProviderError('stripe-fake'));
    }
  }

  cancelPaymentIntent(intentId: string, idempotencyKey: string): Promise<void> {
    this.cancels.push({ intentId, idempotencyKey });
    const i = this.intents.get(intentId);
    if (i === undefined)
      return Promise.reject(new PaymentProviderError('stripe-fake: no such PaymentIntent'));
    if (this.raceOnCancel.delete(intentId)) {
      // branch (d): the payer's confirmation won the race at the vendor
      i.status = 'succeeded';
      i.card ??= { country: 'AZ', fingerprint: `fp_${hex(8)}` };
      i.paymentMethodType ??= 'card';
      return Promise.reject(new PaymentUnexpectedStateError('stripe-fake: intent already succeeded'));
    }
    if (i.status === 'succeeded' || i.status === 'processing') {
      return Promise.reject(
        new PaymentUnexpectedStateError(`stripe-fake: cannot cancel a ${i.status} intent`),
      );
    }
    i.status = 'canceled';
    return Promise.resolve();
  }

  createRefund(r: RefundRequest): Promise<RefundFacts> {
    this.refundCalls.push(r);
    const mode = this.refundFailures.shift();
    if (mode === 'error')
      return Promise.reject(new PaymentProviderError('stripe-fake: simulated refund outage'));
    if (typeof mode === 'object') return Promise.reject(mapRefundCreateError(mode.stripe));
    try {
      const out = this.once(`refund:${r.idempotencyKey}`, () => {
        const i = this.intent(r.paymentIntentId);
        if (i.status !== 'succeeded')
          throw new PaymentUnexpectedStateError('stripe-fake: refund needs a succeeded intent');
        const amount = r.amountCents ?? i.amount - i.refunded;
        if (amount <= 0n || i.refunded + amount > i.amount) {
          throw new PaymentProviderError('stripe-fake: refund exceeds the captured amount');
        }
        i.refunded += amount;
        const refund: FakeRefund = {
          id: `re_fake_${hex(10)}`,
          intentId: i.id,
          amount,
          status: this.nextRefundStatus,
          obligationId: r.obligationId,
          failureReason: this.nextRefundStatus === 'failed' ? this.nextRefundFailureReason : undefined,
        };
        this.refundById.set(refund.id, refund);
        this.refunds.push({
          intentId: i.id,
          amount,
          idempotencyKey: r.idempotencyKey,
          refundId: refund.id,
        });
        return refund;
      });
      // the refund exists at the vendor, but the caller never sees the response (timeout): adoption path
      if (mode === 'lost-response')
        return Promise.reject(new PaymentProviderError('stripe-fake: refund response lost'));
      return Promise.resolve(this.refundFacts(out));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new PaymentProviderError('stripe-fake'));
    }
  }

  retrieveRefund(refundId: string): Promise<RefundFacts> {
    const r = this.refundById.get(refundId);
    return r === undefined
      ? Promise.reject(new PaymentProviderError('stripe-fake: no such refund'))
      : Promise.resolve(this.refundFacts(r));
  }

  listRefunds(intentId: string): Promise<readonly RefundFacts[]> {
    if (this.listFailures > 0) {
      this.listFailures -= 1;
      return Promise.reject(new PaymentProviderError('stripe-fake: simulated list outage'));
    }
    return Promise.resolve(
      [...this.refundById.values()].filter((r) => r.intentId === intentId).map((r) => this.refundFacts(r)),
    );
  }

  listDisputes(intentId: string): Promise<readonly DisputeFacts[]> {
    if (this.listFailures > 0) {
      this.listFailures -= 1;
      return Promise.reject(new PaymentProviderError('stripe-fake: simulated list outage'));
    }
    return Promise.resolve(
      [...this.disputes.values()]
        .filter((d) => d.intentId === intentId)
        .map((d) => ({
          disputeId: d.id,
          paymentIntentId: d.intentId,
          status: d.status,
          amountCents: d.amount,
        })),
    );
  }

  private refundFacts(r: FakeRefund): RefundFacts {
    return {
      refundId: r.id,
      paymentIntentId: r.intentId,
      status: r.status,
      amountCents: r.amount,
      obligationId: r.obligationId,
      failureReason: r.failureReason,
    };
  }

  verifyStripeWebhook(
    rawBody: string,
    signatureHeader: string | undefined,
    nowMs: number,
  ): StripeWebhookEvent | undefined {
    if (!verifyStripeSignature(this.webhookSecret, rawBody, signatureHeader, nowMs)) return undefined;
    return parseStripeEvent(rawBody);
  }

  // ---- drivers (tests / local dev routes) -------------------------------------------------------------------

  /** The payer confirms through Elements. */
  confirm(intentId: string, c: FakeConfirmation): PaymentIntentStatus {
    const i = this.intent(intentId);
    if (i.status === 'succeeded' || i.status === 'canceled') return i.status;
    i.card = { country: c.cardCountry ?? 'AZ', fingerprint: c.cardFingerprint ?? `fp_${hex(8)}` };
    i.paymentMethodType = c.paymentMethodType === 'none' ? undefined : (c.paymentMethodType ?? 'card');
    i.payerEmail = c.payerEmail;
    if (c.outcome === 'declined') {
      i.status = 'requires_payment_method';
      i.declineCode = c.declineCode ?? 'do_not_honor';
    } else {
      i.status = c.outcome;
    }
    return i.status;
  }

  /** A `processing` payment settles (or fails back to `requires_payment_method`). */
  settleProcessing(intentId: string, succeeded: boolean): void {
    const i = this.intent(intentId);
    if (i.status === 'processing') i.status = succeeded ? 'succeeded' : 'requires_payment_method';
  }

  /** The next cancel of this intent loses the race: the intent succeeds and the cancel fails `unexpected_state`. */
  raceSucceedOnCancel(intentId: string): void {
    this.raceOnCancel.add(intentId);
  }

  /** The vendor-side amount / metadata of the intent no longer matches what we priced (a tampered or edited intent). */
  tamper(intentId: string, t: { readonly amountCents: bigint; readonly pricedSha256: string }): void {
    const i = this.intent(intentId);
    i.amount = t.amountCents;
    i.metadata = { ...i.metadata, priced_sha256: t.pricedSha256 };
  }

  status(intentId: string): PaymentIntentStatus {
    return this.intent(intentId).status;
  }

  /** A webhook exactly as Stripe sends it, signed with the real scheme (`at` = signing time, default now). */
  signedEvent(type: string, intentId: string, at = new Date()): SignedStripeEvent {
    const i = this.intent(intentId);
    const object = {
      object: 'payment_intent',
      id: i.id,
      amount: Number(i.amount),
      currency: 'eur',
      status: i.status,
      metadata: i.metadata,
      ...(i.declineCode === undefined
        ? {}
        : {
            last_payment_error: {
              decline_code: i.declineCode,
              payment_method: { card: { country: i.card?.country ?? 'AZ' } },
            },
          }),
    };
    return this.sign({ type, object }, at);
  }

  /** A dispute event (default `charge.dispute.created` / `needs_response`). The dispute is recorded for `listDisputes`. */
  signedDispute(
    intentId: string,
    o: {
      readonly type?: string;
      readonly status?: string;
      readonly amountCents?: bigint;
      readonly disputeId?: string;
      readonly metadataOrderId?: string;
      readonly currency?: string;
      readonly at?: Date;
    } = {},
  ): SignedStripeEvent & { readonly disputeId: string } {
    const intent = this.intent(intentId);
    const disputeId = o.disputeId ?? `dp_fake_${hex(10)}`;
    const status = o.status ?? 'needs_response';
    const amount = o.amountCents ?? intent.amount;
    this.disputes.set(disputeId, { id: disputeId, intentId, status, amount });
    const signed = this.sign(
      {
        type: o.type ?? 'charge.dispute.created',
        object: {
          object: 'dispute',
          id: disputeId,
          payment_intent: intent.id,
          status,
          amount: Number(amount),
          currency: o.currency ?? 'eur',
          ...(o.metadataOrderId === undefined ? {} : { metadata: { order_id: o.metadataOrderId } }),
        },
      },
      o.at ?? new Date(),
    );
    return { ...signed, disputeId };
  }

  /** A `refund.created|updated|failed` event for an existing refund (the stamped obligation id included). */
  signedRefundEvent(type: string, refundId: string, at = new Date()): SignedStripeEvent {
    const r = this.refundById.get(refundId);
    if (r === undefined) throw new PaymentProviderError('stripe-fake: no such refund');
    return this.sign(
      {
        type,
        object: {
          object: 'refund',
          id: r.id,
          payment_intent: r.intentId,
          status: r.status,
          amount: Number(r.amount),
          metadata: r.obligationId === undefined ? {} : { obligation_id: r.obligationId },
        },
      },
      at,
    );
  }

  /** The vendor-side status of an existing refund changes later (a pending refund fails or succeeds). */
  setRefundStatus(refundId: string, status: RefundStatus): void {
    const r = this.refundById.get(refundId);
    if (r === undefined) throw new PaymentProviderError('stripe-fake: no such refund');
    if (status === 'failed' || status === 'canceled') {
      const i = this.intent(r.intentId);
      if (r.status !== 'failed' && r.status !== 'canceled') i.refunded -= r.amount;
    }
    r.status = status;
  }

  /** Status of the next refunds created (default `succeeded`). */
  setNextRefundStatus(status: RefundStatus): void {
    this.nextRefundStatus = status;
  }

  /** `failure_reason` reported by the next refunds that are created `failed`. */
  setNextRefundFailureReason(reason: string | undefined): void {
    this.nextRefundFailureReason = reason;
  }

  /** The next N createRefund calls fail: `error` before the vendor acts, `lost-response` after it created the refund. */
  failNextRefunds(modes: readonly RefundFailure[]): void {
    this.refundFailures = [...modes];
  }

  /** The next N list calls (refunds or disputes) fail. */
  failNextLists(count: number): void {
    this.listFailures = count;
  }

  /** Test seed: an externally created dispute (dashboard / bank), visible to `listDisputes`. */
  seedDispute(intentId: string, disputeId: string, status: string, amount: bigint): void {
    this.disputes.set(disputeId, { id: disputeId, intentId, status, amount });
  }

  /** Test seed: a refund created outside the core (dashboard). */
  seedExternalRefund(intentId: string, amount: bigint, status: RefundStatus = 'succeeded'): string {
    const i = this.intent(intentId);
    i.refunded += amount;
    const id = `re_ext_${hex(10)}`;
    this.refundById.set(id, { id, intentId, amount, status, obligationId: undefined });
    return id;
  }

  private sign(e: { type: string; object: Record<string, unknown> }, at: Date): SignedStripeEvent {
    const unix = Math.floor(at.getTime() / 1000);
    const rawBody = JSON.stringify({
      id: `evt_fake_${hex(12)}`,
      object: 'event',
      type: e.type,
      created: unix,
      data: { object: e.object },
    });
    return { rawBody, signature: signStripePayload(this.webhookSecret, rawBody, unix) };
  }
}
