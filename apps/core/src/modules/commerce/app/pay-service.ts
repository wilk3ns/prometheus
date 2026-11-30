import { createHash } from 'node:crypto';
import { ApiError, type Locale, type PayCheckoutRequest } from '@prometheus/contracts';
import { PaymentUnexpectedStateError, type PaymentPort, type RateLimitPort } from '@prometheus/infra-ports';
import type { ClockPort } from '@prometheus/kernel';
import { assertAttestations, declineHelp } from './copy-bound.js';
import {
  orderTotalsView,
  vatBlockStateOf,
  tokenSha256,
  pricingError,
  type CheckoutService,
  type RequestFacts,
} from './checkout-service.js';
import type { OrderStore, OrderView } from './ports.js';

/**
 * Parent payment API (ENG-T4 §4.2, `aud=pay`): the capability token travels in the BODY only (never in a URL or a
 * log) and is looked up by its SHA-256. Rate limited per IP (10 / min) with an invalid-token tarpit (>= 5 misses in
 * 10 min -> 429). Any missing / revoked / expired / consumed link is `410 LINK_GONE` with zero personal data.
 * `/pay/checkout` re-validates the live price in one SERIALIZABLE transaction (409 PRICE_CHANGED, reservations and
 * the PaymentIntent amount updated) and is idempotent per (order.applicant_id, route, idempotency_key) AFTER the
 * capability was validated (Q7); a replay re-reads the client secret from the provider.
 */
export const PAY_RATE_LIMIT_PER_MIN = 10;
export const PAY_MISS_LIMIT = 5;
export const PAY_MISS_WINDOW_SECONDS = 600;
const CHECKOUT_ROUTE = 'POST /api/v1/pay/checkout';

export interface PayIdempotencyPort {
  begin(
    applicantId: string,
    route: string,
    key: string,
    requestSha256: string,
  ): Promise<
    | { readonly kind: 'NEW' }
    | { readonly kind: 'REPLAY'; readonly status: number; readonly body: unknown }
    | { readonly kind: 'MISMATCH' }
    | { readonly kind: 'IN_PROGRESS' }
  >;
  finish(applicantId: string, route: string, key: string, status: number, body: unknown): Promise<void>;
  abandon(applicantId: string, route: string, key: string): Promise<void>;
}

export interface PayServiceDeps {
  readonly orders: OrderStore;
  readonly checkout: CheckoutService;
  readonly payments: PaymentPort;
  readonly rateLimit: RateLimitPort;
  readonly idempotency: PayIdempotencyPort;
  readonly clock: ClockPort;
  readonly isMinor: (dob: string, nowUtc: Date) => boolean;
  /** Opaque per-IP reference for the Valkey buckets (no raw IP at rest, even ephemeral). */
  readonly ipRef: (ip: string) => string;
  readonly log: (event: Record<string, unknown>) => void;
}

export class PayService {
  constructor(private readonly deps: PayServiceDeps) {}

  private async throttle(ip: string | undefined): Promise<string> {
    const ref = this.deps.ipRef(ip ?? 'unknown');
    const rate = await this.deps.rateLimit.hit(`pay-ip:${ref}`, PAY_RATE_LIMIT_PER_MIN, 60);
    if (!rate.allowed)
      throw new ApiError('RATE_LIMITED', undefined, { retryAfterSeconds: rate.retryAfterSeconds });
    const misses = await this.deps.rateLimit.peek(`pay-miss:${ref}`, PAY_MISS_LIMIT - 1);
    if (!misses.allowed)
      throw new ApiError('RATE_LIMITED', undefined, { retryAfterSeconds: misses.retryAfterSeconds });
    return ref;
  }

  private async gone(ref: string): Promise<never> {
    await this.deps.rateLimit.hit(`pay-miss:${ref}`, PAY_MISS_LIMIT - 1, PAY_MISS_WINDOW_SECONDS);
    throw new ApiError('LINK_GONE');
  }

  /** The live link + its open order, or 410 (a miss counts towards the tarpit). */
  private async live(token: string, ref: string): Promise<{ linkId: string; order: OrderView }> {
    const link = await this.deps.orders.findLink(tokenSha256(token));
    if (
      link === undefined ||
      link.status !== 'ACTIVE' ||
      link.expiresAt.getTime() <= this.deps.clock.now().getTime()
    ) {
      return this.gone(ref);
    }
    const order = await this.deps.orders.findOrder(link.orderId);
    if (order === undefined || order.status !== 'PENDING_PARENT' || order.applicantId === null)
      return this.gone(ref);
    return { linkId: link.linkId, order };
  }

  async resolve(token: string, ip: string | undefined) {
    const ref = await this.throttle(ip);
    const { order } = await this.live(token, ref);
    const buyer =
      order.applicantId === null ? undefined : await this.deps.orders.readBuyer(order.applicantId);
    if (buyer === undefined) return this.gone(ref);
    return {
      order_ref: order.orderRef,
      student_full_name: buyer.fullNameLatin,
      lines: order.items
        .filter((i) => i.itemStatus === 'ACTIVE')
        .map((i) => ({
          program_id: i.programId,
          admission_season: i.admissionSeason,
          pricing_tier: i.pricingTier,
          unit_price_eur_cents: Number(i.unitPrice),
          discount_eur_cents: Number(i.discount),
          effective_cash_eur_cents: Number(i.effectiveCash),
        })),
      totals: orderTotalsView(order, vatBlockStateOf(order)),
      priced_sha256: order.pricedSha256,
      vat_block_state: vatBlockStateOf(order),
      requires_guardian: buyer.dob !== null && this.deps.isMinor(buyer.dob, this.deps.clock.now()),
      locale_default: buyer.preferredLanguage,
      expires_at: order.paymentWindowExpiresAt.toISOString(),
    };
  }

  async checkout(body: PayCheckoutRequest, facts: RequestFacts) {
    const ref = await this.throttle(facts.edge.clientIp);
    const { linkId, order } = await this.live(body.token, ref);
    const applicantId = order.applicantId ?? '';
    const key = body.idempotency_key.toLowerCase();
    const requestSha256 = createHash('sha256').update(JSON.stringify(body)).digest('hex');
    const begin = await this.deps.idempotency.begin(applicantId, CHECKOUT_ROUTE, key, requestSha256);
    switch (begin.kind) {
      case 'MISMATCH':
        throw new ApiError('IDEMPOTENCY_KEY_REUSED');
      case 'IN_PROGRESS':
        throw new ApiError('STATE_CONFLICT', 'a request with this idempotency_key is in flight');
      case 'REPLAY': {
        const stored = begin.body as { replay?: Record<string, unknown> } | null;
        const secret =
          order.providerPaymentIntentId === null
            ? null
            : await this.deps.payments.retrieveClientSecret(order.providerPaymentIntentId);
        return { replayed: true, ...(stored?.replay ?? {}), payment_intent_client_secret: secret };
      }
      case 'NEW':
        break;
    }
    try {
      const out = await this.checkoutOnce(linkId, order, body, facts);
      await this.deps.idempotency.finish(applicantId, CHECKOUT_ROUTE, key, 200, {
        replay: { order_id: out.order_id, status: out.status, priced_sha256: out.priced_sha256 },
      });
      return out;
    } catch (error) {
      await this.deps.idempotency.abandon(applicantId, CHECKOUT_ROUTE, key);
      throw error;
    }
  }

  private async checkoutOnce(
    linkId: string,
    order: OrderView,
    body: PayCheckoutRequest,
    facts: RequestFacts,
  ) {
    const buyer =
      order.applicantId === null ? undefined : await this.deps.orders.readBuyer(order.applicantId);
    if (buyer === undefined) throw new ApiError('LINK_GONE');
    // the card country is known once the payer tried a card on this order's intent (a failed / pending attempt)
    const prior =
      order.providerPaymentIntentId === null
        ? undefined
        : await this.deps.payments.retrievePaymentFacts(order.providerPaymentIntentId);
    // review M-3: while the attached intent is processing or already succeeded nothing may be re-priced or re-signed
    if (prior?.status === 'processing' || prior?.status === 'succeeded') {
      throw new ApiError(
        'STATE_CONFLICT',
        'PAYMENT_IN_PROGRESS: a payment for this order is being processed',
      );
    }
    const priorCard = prior?.cardBinCountry;
    await this.deps.checkout.assertNonEu(buyer, facts, order.id, priorCard);
    const minor = buyer.dob !== null && this.deps.isMinor(buyer.dob, this.deps.clock.now());
    assertAttestations(body.locale, body.attestations, minor, body.guardian);
    const outcome = await this.deps.orders.payCheckout(
      linkId,
      body.priced_sha256,
      this.deps.checkout.logsOf(buyer, facts, body, body.locale, priorCard),
      minor,
    );
    switch (outcome.kind) {
      case 'GONE':
        throw new ApiError('LINK_GONE');
      case 'PRICING_FAILED':
        throw pricingError(outcome.failure);
      case 'PRICE_CHANGED': {
        const o = outcome.order;
        if (outcome.detachedIntentId !== null) await this.cancelDetached(outcome.detachedIntentId, o.id);
        throw new ApiError('PRICE_CHANGED', undefined, {
          priceChange: { newTotals: orderTotalsView(o, vatBlockStateOf(o)), newPricedSha256: o.pricedSha256 },
        });
      }
      case 'READY':
        break;
    }
    const ready = outcome.order;
    const settled = await this.deps.checkout.settle(ready);
    return {
      order_id: ready.id,
      order_ref: ready.orderRef,
      status: settled.status,
      priced_sha256: ready.pricedSha256,
      gross_eur_cents: Number(ready.gross),
      payment_intent_client_secret: settled.clientSecret,
    };
  }

  /**
   * M-3: the intent detached by a re-price is CANCELLED at Stripe (never re-amounted), so its client secret is dead.
   * If it succeeded in the race window, WF-01 refunds it in full as a foreign intent (it is no longer attached).
   */
  private async cancelDetached(intentId: string, orderId: string): Promise<void> {
    try {
      await this.deps.payments.cancelPaymentIntent(intentId, `reprice-cancel:${intentId}`);
    } catch (error) {
      if (!(error instanceof PaymentUnexpectedStateError)) throw error;
      this.deps.log({ event: 'REPRICE_CANCEL_LOST_RACE', severity: 'P1', orderId, intentId });
    }
  }

  async declineHelp(locale: Locale, ip: string | undefined) {
    await this.throttle(ip);
    return declineHelp(locale);
  }
}
