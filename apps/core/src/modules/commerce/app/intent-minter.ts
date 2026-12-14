import { ApiError } from '@prometheus/contracts';
import {
  PaymentIdempotencyMismatchError,
  PaymentProviderError,
  PaymentRefusedError,
  type PaymentPort,
} from '@prometheus/infra-ports';
import type { ClockPort } from '@prometheus/kernel';
import { piCreateKey } from '../domain/stripe-keys.js';
import type { IntentConfirmationStore } from '../settlement/ports.js';
import type { OrderStore, OrderView } from './ports.js';

/** First retry of an unknown create after this long; the sweep doubles it (see `IntentConfirmationSweep`). */
export const CONFIRM_FIRST_RETRY_MS = 15_000;

/**
 * What a mint answered. `READY`: the intent is attached and `clientSecret` is the one to confirm. `CONFIRMING`: the vendor
 * did not answer (timeout, 5xx, lost response, conflict, rate limit): the order stays open WITHOUT an intent and
 * `IntentConfirmationSweep` retries the SAME key until the intent is adopted (founder directive 2026-12-17, point 4).
 */
export type MintOutcome =
  { readonly kind: 'READY'; readonly clientSecret: string } | { readonly kind: 'CONFIRMING' };

export interface IntentMinterDeps {
  readonly orders: OrderStore;
  readonly payments: PaymentPort;
  readonly confirmations: Pick<IntentConfirmationStore, 'mark'>;
  /** Runs the freshly enqueued settlement obligations now (best effort; the driver is the backstop). */
  readonly settle: (obligationIds: readonly string[]) => Promise<void>;
  readonly clock: ClockPort;
  readonly log: (event: Record<string, unknown>) => void;
}

/**
 * The one place an order gets its PaymentIntent (never inside a database transaction).
 *
 * Outcomes of the create, and what each does to the order:
 *  - created, attached                      -> READY (the order stays open and payable)
 *  - created but the order cannot take it   -> the intent is cancelled through a durable CANCEL_INTENT (M-11), STATE_CONFLICT
 *  - DEFINITE refusal (`PaymentRefusedError`, a 4xx that is no conflict / timeout / rate limit / idempotency error)
 *                                           -> the order CLOSES (nothing was created); 503 DEPENDENCY_DEGRADED
 *  - UNKNOWN outcome (`PaymentProviderError`: timeout, 5xx, connection, 408/409/429, lost response)
 *                                           -> the order stays OPEN, a confirmation row is kept, CONFIRMING; the same key is
 *                                              replayed until Stripe returns the intent it may already have created
 *  - key reused with other parameters       -> `PaymentIdempotencyMismatchError` propagates (a bug alarm, never re-keyed)
 * An already attached intent is reused as is (its amount is never mutated, M-3); failing to read its secret leaves the order open.
 */
export class IntentMinter {
  constructor(private readonly d: IntentMinterDeps) {}

  async mint(order: OrderView): Promise<MintOutcome> {
    if (order.providerPaymentIntentId !== null) return this.reuse(order.providerPaymentIntentId);
    let minted: { intentId: string; clientSecret: string };
    try {
      // DETERMINISTIC from durable state (never a random nonce): a restart or a lost response retries with the SAME key
      // and the SAME params, so Stripe replays the one intent. A re-priced order has another hash, and an intent we wrote
      // off (a CANCEL_INTENT row) bumps the attempt number: neither revives a cancelled intent (review M-3).
      const attempt = await this.d.orders.intentAttemptNo(order.id);
      minted = await this.d.payments.createPaymentIntent({
        orderId: order.id,
        amountCents: order.gross,
        pricedSha256: order.pricedSha256,
        idempotencyKey: piCreateKey(order.id, order.pricedSha256, attempt),
      });
    } catch (error) {
      if (error instanceof PaymentRefusedError) return this.refused(order, error);
      if (error instanceof PaymentProviderError) return this.unconfirmed(order);
      if (error instanceof PaymentIdempotencyMismatchError) {
        // the same key with other parameters: a bug in OUR key derivation, never re-keyed; a human reads this
        this.d.log({ event: 'PAYMENT_IDEMPOTENCY_MISMATCH', severity: 'P0', orderId: order.id });
      }
      throw error;
    }
    let attached: boolean;
    try {
      attached = await this.d.orders.attachIntent(order.id, minted.intentId, order.pricedSha256);
    } catch (error) {
      // R1b M-33 (founder: ONE PaymentIntent per order): a THROWN attach (a database blip) says nothing about the order, so the intent is NOT cancelled (another tab may be
      // confirming it) and no new key is minted: the order stays open CONFIRMING and the sweep replays the SAME key, which returns this very intent. Only a DEFINITE `false`
      // (the order is not open or was re-priced) writes the intent off below.
      this.d.log({
        event: 'PAYMENT_INTENT_ATTACH_FAILED',
        severity: 'P2',
        orderId: order.id,
        intentId: minted.intentId,
      });
      return this.unconfirmed(order).catch(() => {
        throw error;
      });
    }
    if (!attached) {
      await this.cancelOrphan(order.id, minted.intentId);
      throw new ApiError('STATE_CONFLICT', 'order is no longer open');
    }
    return { kind: 'READY', clientSecret: minted.clientSecret };
  }

  private async reuse(intentId: string): Promise<MintOutcome> {
    try {
      return { kind: 'READY', clientSecret: await this.d.payments.retrieveClientSecret(intentId) };
    } catch (error) {
      if (!(error instanceof PaymentProviderError)) throw error;
      // nothing to confirm: the intent is attached and the order stays open; the client asks again
      throw new ApiError('DEPENDENCY_DEGRADED', 'payment provider unavailable', { retryAfterSeconds: 5 });
    }
  }

  private async refused(order: OrderView, error: PaymentRefusedError): Promise<never> {
    this.d.log({
      event: 'PAYMENT_INTENT_CREATE_REFUSED',
      severity: 'P1',
      orderId: order.id,
      vendorCode: error.vendorCode,
    });
    await this.closeOrder(order);
    throw new ApiError('DEPENDENCY_DEGRADED', 'payment provider refused the request');
  }

  private async unconfirmed(order: OrderView): Promise<MintOutcome> {
    const now = this.d.clock.now();
    await this.d.confirmations.mark(order.id, now, new Date(now.getTime() + CONFIRM_FIRST_RETRY_MS));
    this.d.log({ event: 'PAYMENT_INTENT_CREATE_UNCONFIRMED', severity: 'P2', orderId: order.id });
    return { kind: 'CONFIRMING' };
  }

  /** Closes an open order whose intent can never exist (`OPS`); a no-op for an order that is not open any more. */
  async closeOrder(order: Pick<OrderView, 'id' | 'status'>): Promise<void> {
    if (order.status !== 'PENDING_PAYMENT') return;
    const id = await this.d.orders.requestClose(order.id, 'OPS');
    if (id !== undefined) await this.d.settle([id]);
  }

  /**
   * Only a failed DURABLE enqueue is a P0 (the intent is then known to no obligation: the orphan sweep is the net). A
   * failed inline kick is nothing: the obligation exists and the driver runs it.
   */
  private async cancelOrphan(orderId: string, intentId: string): Promise<void> {
    let id: string;
    try {
      id = await this.d.orders.enqueueCancelIntent(orderId, intentId);
    } catch {
      this.d.log({ event: 'CANCEL_INTENT_NOT_ENQUEUED', severity: 'P0', orderId, intentId });
      return;
    }
    try {
      await this.d.settle([id]);
    } catch {
      this.d.log({ event: 'CANCEL_INTENT_KICK_FAILED', severity: 'P3', orderId, intentId });
    }
  }
}
