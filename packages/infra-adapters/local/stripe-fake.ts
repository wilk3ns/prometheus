import { randomBytes } from 'node:crypto';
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
  refunded: bigint;
}

export interface FakeConfirmation {
  readonly outcome: 'succeeded' | 'processing' | 'requires_action' | 'declined';
  readonly cardCountry?: string;
  readonly cardFingerprint?: string;
  readonly payerEmail?: string;
  readonly declineCode?: string;
}

export interface SignedStripeEvent {
  readonly rawBody: string;
  readonly signature: string;
}

const hex = (n: number) => randomBytes(n).toString('hex');

export class StripeFake implements PaymentPort {
  readonly refunds: Array<{ intentId: string; amount: bigint; idempotencyKey: string }> = [];
  /** Every cancel attempt: the intent and the idempotency key the core sent. */
  readonly cancels: Array<{ intentId: string; idempotencyKey: string }> = [];
  private readonly intents = new Map<string, FakeIntent>();
  private readonly byKey = new Map<string, unknown>();
  private readonly raceOnCancel = new Set<string>();
  private failCreates = 0;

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

  createOrUpdatePaymentIntent(r: IntentRequest): Promise<MintedIntent> {
    if (this.failCreates > 0) {
      this.failCreates -= 1;
      return Promise.reject(new PaymentProviderError('stripe-fake: simulated outage'));
    }
    try {
      return Promise.resolve(
        this.once(`upsert:${r.idempotencyKey}`, () => {
          if (r.existingIntentId !== undefined) {
            const i = this.intent(r.existingIntentId);
            if (i.status === 'succeeded' || i.status === 'canceled' || i.status === 'processing') {
              throw new PaymentUnexpectedStateError(`stripe-fake: cannot update a ${i.status} intent`);
            }
            i.amount = r.amountCents;
            i.metadata = { order_id: r.orderId, priced_sha256: r.pricedSha256 };
            return { intentId: i.id, clientSecret: i.clientSecret };
          }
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
          };
          this.intents.set(id, created);
          return { intentId: id, clientSecret: created.clientSecret };
        }),
      );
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
      });
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new PaymentProviderError('stripe-fake'));
    }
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

  refundPaymentIntent(
    intentId: string,
    amountCents: bigint | undefined,
    idempotencyKey: string,
  ): Promise<{ readonly refundId: string }> {
    try {
      return Promise.resolve(
        this.once(`refund:${idempotencyKey}`, () => {
          const i = this.intent(intentId);
          if (i.status !== 'succeeded')
            throw new PaymentUnexpectedStateError('stripe-fake: refund needs a succeeded intent');
          const amount = amountCents ?? i.amount - i.refunded;
          if (amount <= 0n || i.refunded + amount > i.amount) {
            throw new PaymentProviderError('stripe-fake: refund exceeds the captured amount');
          }
          i.refunded += amount;
          this.refunds.push({ intentId, amount, idempotencyKey });
          return { refundId: `re_fake_${hex(10)}` };
        }),
      );
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new PaymentProviderError('stripe-fake'));
    }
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

  signedDispute(intentId: string, at = new Date()): SignedStripeEvent & { readonly disputeId: string } {
    const disputeId = `dp_fake_${hex(10)}`;
    const signed = this.sign(
      {
        type: 'charge.dispute.created',
        object: { object: 'dispute', id: disputeId, payment_intent: this.intent(intentId).id },
      },
      at,
    );
    return { ...signed, disputeId };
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
