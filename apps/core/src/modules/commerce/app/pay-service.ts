import { createHash } from 'node:crypto';
import {
  ApiError,
  type Locale,
  type PayCheckoutRequest,
  type PayLinkGoneReason,
  type PayStatusState,
} from '@prometheus/contracts';
import type { PaymentPort, RateLimitPort } from '@prometheus/infra-ports';
import type { ClockPort } from '@prometheus/kernel';
import { assertAttestations, declineHelp } from './copy-bound.js';
import { orderTotalsView, vatBlockStateOf } from './order-read.js';
import { tokenSha256, pricingError, type CheckoutService, type RequestFacts } from './checkout-service.js';
import type { OrderStore, OrderView, ProgramFacts } from './ports.js';

/**
 * Parent payment API (ENG-T4 §4.2, `aud=pay`): the capability token travels in the BODY only (never in a URL or a
 * log) and is looked up by its SHA-256. Rate limited per IP (10 / min) with an invalid-token tarpit (>= 5 misses in
 * 10 min -> 429). Any missing / revoked / expired / consumed link is `410 LINK_GONE` with zero personal data.
 * `/pay/checkout` honours the confirmed offer (S-2b: no re-price, 409 when the confirmed hash is not the order's
 * frozen one, live catalog gates only) in one `commerceTx` and is idempotent per (order.applicant_id, route,
 * idempotency_key) AFTER the capability was validated (Q7); a replay re-reads the client secret from the provider.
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

/**
 * What the payer is shown. A SWAP_DELTA order has no items until it is paid (rule 10 creates them): its single line is the
 * programme the student upgrades to, priced as the order froze it (list price, the value already paid as discount, the delta).
 */
const PAID_STATUSES: ReadonlySet<string> = new Set(['PAID', 'PARTIALLY_REFUNDED', 'REFUNDED', 'DISPUTED']);

const programIdsOf = (order: OrderView): string[] =>
  order.orderKind === 'SWAP_DELTA'
    ? order.inputs.items.slice(0, 1).map((i) => i.program_id)
    : order.items.map((i) => i.programId);

function payerLines(order: OrderView, facts: ReadonlyMap<string, ProgramFacts>) {
  const named = (programId: string) => ({
    university_name: facts.get(programId)?.universityName ?? '',
    program_name: facts.get(programId)?.programName ?? '',
    source_url: facts.get(programId)?.sourceUrl ?? null,
  });
  if (order.orderKind === 'SWAP_DELTA') {
    const target = order.inputs.items[0];
    return target === undefined
      ? []
      : [
          {
            program_id: target.program_id,
            admission_season: target.admission_season,
            ...named(target.program_id),
            pricing_tier: null,
            unit_price_eur_cents: Number(order.listSubtotal),
            discount_eur_cents: Number(order.tier1Discount),
            effective_cash_eur_cents: Number(order.listSubtotal - order.tier1Discount),
          },
        ];
  }
  return order.items
    .filter((i) => i.itemStatus === 'ACTIVE')
    .map((i) => ({
      program_id: i.programId,
      admission_season: i.admissionSeason,
      ...named(i.programId),
      pricing_tier: i.pricingTier,
      unit_price_eur_cents: Number(i.unitPrice),
      discount_eur_cents: Number(i.discount),
      effective_cash_eur_cents: Number(i.effectiveCash),
    }));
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
    throw new ApiError('LINK_GONE', 'EXPIRED' satisfies PayLinkGoneReason);
  }

  /** The state of the link's order for the payer: a miss that is a real, settled order is PAID (never a tarpit miss), everything else is a miss. */
  private async stateOf(token: string): Promise<{ state: PayStatusState; orderRef: string | null }> {
    const link = await this.deps.orders.findLink(tokenSha256(token));
    if (link === undefined) return { state: 'EXPIRED', orderRef: null };
    const order = await this.deps.orders.findOrder(link.orderId);
    if (order === undefined) return { state: 'EXPIRED', orderRef: null };
    if (PAID_STATUSES.has(order.status)) return { state: 'PAID', orderRef: order.orderRef };
    const open =
      link.status === 'ACTIVE' &&
      link.expiresAt.getTime() > this.deps.clock.now().getTime() &&
      order.status === 'PENDING_PARENT';
    return { state: open ? 'OPEN' : 'EXPIRED', orderRef: open ? order.orderRef : null };
  }

  /** The live link + its open order, or 410 (a miss counts towards the tarpit). */
  private async live(token: string, ref: string): Promise<{ linkId: string; order: OrderView }> {
    const link = await this.deps.orders.findLink(tokenSha256(token));
    const order = link === undefined ? undefined : await this.deps.orders.findOrder(link.orderId);
    // a link whose order is settled says so (410 PAID): the payer reopening the email after paying is no probe, so it does not feed the tarpit
    if (order !== undefined && PAID_STATUSES.has(order.status))
      throw new ApiError('LINK_GONE', 'PAID' satisfies PayLinkGoneReason);
    if (
      link === undefined ||
      link.status !== 'ACTIVE' ||
      link.expiresAt.getTime() <= this.deps.clock.now().getTime()
    ) {
      return this.gone(ref);
    }
    if (order === undefined || order.status !== 'PENDING_PARENT' || order.applicantId === null)
      return this.gone(ref);
    return { linkId: link.linkId, order };
  }

  /** `POST /pay/status`: OPEN / PAID / EXPIRED, with the order reference once it is the payer's to know. Throttled like every pay route; a token that names nothing is a tarpit miss. */
  async status(
    token: string,
    ip: string | undefined,
  ): Promise<{ state: PayStatusState; order_ref: string | null }> {
    const ref = await this.throttle(ip);
    const { state, orderRef } = await this.stateOf(token);
    if (state === 'EXPIRED' && orderRef === null)
      await this.deps.rateLimit.hit(`pay-miss:${ref}`, PAY_MISS_LIMIT - 1, PAY_MISS_WINDOW_SECONDS);
    return { state, order_ref: orderRef };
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
      lines: payerLines(order, await this.deps.orders.programFacts(programIdsOf(order))),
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
    // ADR-S-T7-21: at the cap of failed confirmations (counted over the applicant's orders) no new attempt starts
    await this.deps.checkout.assertAttemptsLeft(order.applicantId ?? '');
    // an attached intent that is already in flight must not be paid / signed over again
    const prior =
      order.providerPaymentIntentId === null
        ? undefined
        : await this.deps.payments.retrievePaymentFacts(order.providerPaymentIntentId);
    if (prior?.status === 'processing' || prior?.status === 'succeeded') {
      throw new ApiError('PAYMENT_IN_PROGRESS', 'a payment for this order is being processed');
    }
    // a card the vendor already saw on this order (declined attempt) is part of the gate's evidence
    await this.deps.checkout.assertNonEu(buyer, facts, order.id, prior?.cardBinCountry);
    const minor = buyer.dob !== null && this.deps.isMinor(buyer.dob, this.deps.clock.now());
    assertAttestations(body.locale, body.attestations, minor, body.guardian);
    const outcome = await this.deps.orders.payCheckout(
      linkId,
      body.priced_sha256,
      this.deps.checkout.logsOf(buyer, facts, body, body.locale, prior?.cardBinCountry),
      minor,
      body.payer_email ?? null,
    );
    switch (outcome.kind) {
      case 'GONE':
        throw new ApiError('LINK_GONE');
      case 'STATE_CONFLICT':
        throw new ApiError('STATE_CONFLICT');
      case 'PRICING_FAILED':
        throw pricingError(outcome.failure);
      case 'READY':
        break;
    }
    const ready = outcome.order;
    const settled = await this.deps.checkout.settleOrder(ready, outcome.obligationId);
    return {
      order_id: ready.id,
      order_ref: ready.orderRef,
      status: settled.status,
      priced_sha256: ready.pricedSha256,
      gross_eur_cents: Number(ready.gross),
      payment_intent_client_secret: settled.clientSecret,
      intent_state: settled.intentState,
    };
  }

  async declineHelp(locale: Locale, ip: string | undefined) {
    await this.throttle(ip);
    return declineHelp(locale);
  }
}
