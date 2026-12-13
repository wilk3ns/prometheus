import { createHash, randomBytes } from 'node:crypto';
import {
  ApiError,
  type CreateOrderRequest,
  type OrderTotals,
  type ParentLinkRequest,
  type QuoteRequest,
} from '@prometheus/contracts';
import { PaymentProviderError, type EdgeContext, type PaymentPort } from '@prometheus/infra-ports';
import type { ClockPort, IdGen } from '@prometheus/kernel';
import {
  PROMO_SEASON_CAP_CENTS,
  QUOTE_TTL_MS,
  PARENT_LINK_TTL_MS,
  REWARD_VEST_MS,
  eurAmount,
  nonEuGate,
} from '../domain/rules.js';
import type { PricedOrder } from '../domain/pricing.js';
import { assertAttestations, renderParentInvite } from './copy-bound.js';
import { assertNotDeleting } from './checkout-guards.js';
import type {
  Buyer,
  CheckoutLogs,
  InviteMailPort,
  CommerceConfig,
  OrderStore,
  OpenOrderScope,
  OrderView,
  PricedCart,
  PricingFailure,
  QuoteInputs,
} from './ports.js';

/**
 * Student commerce (ENG-T4 §4.1, `aud=app`, behind the 15s Profile Gate): quote -> order (self checkout) or parent
 * pay link, link regeneration, order and credit views. Money invariants live in the SERIALIZABLE store transactions;
 * this layer runs the gates that need request context (Non-EU, attestations, minor guardian) and the vendor calls
 * that must never run inside a database transaction (Stripe, mail).
 */
export type RejectedWrite = 'WRITTEN' | 'THROTTLED' | 'APPLICANT_GONE' | 'LOCK_BUSY';

export interface RejectedEvidencePort {
  /**
   * Writes the REJECTED Non-EU evidence in its own commit (before the 403 is returned), outside L0. Rate limited per
   * applicant and per IP (M-10): a throttled attempt is still refused, but appends nothing.
   */
  appendRejected(e: {
    readonly applicantId: string;
    readonly orderId: string | null;
    readonly ipCountry: string | null;
    readonly cardBinCountry: string | null;
    readonly declaredResidency: string;
    readonly vpnDetected: boolean;
    readonly asn: number | null;
    readonly clientIp: string | null;
  }): Promise<RejectedWrite>;
}

export interface CheckoutServiceDeps {
  readonly orders: OrderStore;
  /** Runs the freshly enqueued settlement obligations now (best effort; the driver is the backstop). */
  readonly settle: (obligationIds: readonly string[]) => Promise<void>;
  readonly payments: PaymentPort;
  readonly evidence: RejectedEvidencePort;
  readonly mail: InviteMailPort;
  readonly ids: IdGen;
  readonly clock: ClockPort;
  readonly config: CommerceConfig;
  readonly isMinor: (dob: string, nowUtc: Date) => boolean;
  readonly log: (event: Record<string, unknown>) => void;
}

export interface RequestFacts {
  readonly edge: EdgeContext;
  readonly userAgent: string | undefined;
}

export function totalsView(t: PricedOrder['totals']): OrderTotals {
  return {
    list_subtotal_eur_cents: Number(t.listSubtotal),
    tier1_discount_eur_cents: Number(t.tier1Discount),
    promo_discount_eur_cents: Number(t.promoDiscount),
    swap_credit_used_eur_cents: Number(t.swapCreditUsed),
    promo_credit_used_eur_cents: Number(t.promoCreditUsed),
    gross_eur_cents: Number(t.gross),
    vat_eur_cents: Number(t.vat),
    net_eur_cents: Number(t.net),
    approx_azn: Number(t.approxAzn),
    vat_block_state: t.vatBlockState,
  };
}

export function orderTotalsView(o: OrderView, vatBlockState: OrderTotals['vat_block_state']): OrderTotals {
  return {
    list_subtotal_eur_cents: Number(o.listSubtotal),
    tier1_discount_eur_cents: Number(o.tier1Discount),
    promo_discount_eur_cents: Number(o.promoDiscount),
    swap_credit_used_eur_cents: Number(o.swapCreditUsed),
    promo_credit_used_eur_cents: Number(o.promoCreditUsed),
    gross_eur_cents: Number(o.gross),
    vat_eur_cents: Number(o.vat),
    net_eur_cents: Number(o.net),
    approx_azn: Number((o.gross * 188n + 9_999n) / 10_000n),
    vat_block_state: vatBlockState,
  };
}

/** The VAT block state of a stored order (same rule as the waterfall's split). */
export function vatBlockStateOf(o: OrderView): OrderTotals['vat_block_state'] {
  if (o.taxJurisdiction === 'AZ') {
    return o.azVatRegime === 'PRE_STS_BETA' ? 'BETA_BANK_WITHHOLDING_NOTICE' : 'VAT_18_INCLUDED_BADGE';
  }
  return o.vat > 0n ? 'VAT_INCLUDED' : null;
}

export function pricingError(failure: PricingFailure): ApiError {
  switch (failure.kind) {
    case 'OUT_OF_CATALOG':
      return new ApiError('OUT_OF_CATALOG', failure.programId);
    case 'DEADLINE_BUFFER':
      return new ApiError('DEADLINE_BUFFER', failure.programId);
    case 'MIN_CART_2_APPS_115_EUR':
      return new ApiError('MIN_CART_2_APPS_115_EUR');
    case 'VAT_REGISTRATION_PENDING':
      return new ApiError('VALIDATION_FAILED', 'VAT_REGISTRATION_PENDING', { status: 422 });
    case 'EMPTY_CART':
    case 'DUPLICATE_ITEM':
      return new ApiError('VALIDATION_FAILED', failure.kind, { status: 422 });
    case 'SWAP_REFUSED':
      return new ApiError(failure.code, failure.detail);
  }
}

export function priceChanged(cart: PricedCart): ApiError {
  return new ApiError('PRICE_CHANGED', undefined, {
    priceChange: { newTotals: totalsView(cart.priced.totals), newPricedSha256: cart.pricedSha256 },
  });
}

export function linesView(cart: PricedCart) {
  return cart.priced.lines.map((l, i) => ({
    program_id: l.programId,
    admission_season: l.admissionSeason,
    program_name: cart.lines[i]?.programName ?? '',
    university_name: cart.lines[i]?.universityName ?? '',
    pricing_tier: l.tier,
    unit_price_eur_cents: Number(l.unitPrice),
    tier1_discount_eur_cents: Number(l.tier1Discount),
    promo_discount_eur_cents: Number(l.promoDiscount),
    effective_cash_eur_cents: Number(l.effectiveCash),
    official_portal_fee_eur_cents:
      cart.lines[i]?.officialPortalFeeEurCents === null ||
      cart.lines[i]?.officialPortalFeeEurCents === undefined
        ? null
        : Number(cart.lines[i]?.officialPortalFeeEurCents),
  }));
}

export const tokenSha256 = (token: string): string =>
  createHash('sha256').update(token, 'utf8').digest('hex');

export class CheckoutService {
  constructor(private readonly deps: CheckoutServiceDeps) {}

  private async buyer(applicantId: string): Promise<Buyer> {
    const b = await this.deps.orders.readBuyer(applicantId);
    if (b === undefined || !b.profileCompleted || b.residenceCountry === null) {
      throw new ApiError('PROFILE_COMPLETION_REQUIRED', '/profile/completion');
    }
    return b;
  }

  /**
   * Cart edits supersede earlier unpaid orders: they are closed (CART_EDIT) before the new order reserves credits. A CART
   * closes open CARTs only; a SWAP_DELTA closes only the open SWAP_DELTA of the SAME application (ENG-T5 section 3.1).
   */
  private async closeOpenOrders(applicantId: string, scope: OpenOrderScope): Promise<void> {
    const requested: string[] = [];
    for (const id of await this.deps.orders.openOrderIds(applicantId, scope)) {
      const obligationId = await this.deps.orders.requestClose(id, 'CART_EDIT');
      if (obligationId !== undefined) requested.push(obligationId);
    }
    if (requested.length === 0) return;
    await this.deps.settle(requested);
    // a close that could not finish yet (a payment is processing) keeps its order open: the cart cannot change now
    if ((await this.deps.orders.openOrderIds(applicantId, scope)).length > 0) {
      throw new ApiError('STATE_CONFLICT', 'a previous payment is still being processed');
    }
  }

  async quote(applicantId: string, request: QuoteRequest) {
    const buyer = await this.buyer(applicantId);
    const inputs: QuoteInputs =
      request.kind === 'SWAP_DELTA'
        ? {
            kind: 'SWAP_DELTA',
            items: [{ program_id: request.program_ids[0] ?? '', admission_season: request.admission_season }],
            promoCode: null,
            seasonCode: this.deps.config.seasonCode,
            swap: { applicationId: request.application_id },
          }
        : {
            kind: 'CART',
            items: request.items,
            promoCode: request.promo_code ?? null,
            seasonCode: this.deps.config.seasonCode,
          };
    // credits reserved by the applicant's own unpaid orders of the same kind count: a new order closes those first
    const outcome = await this.deps.orders.price(
      buyer,
      inputs,
      await this.deps.orders.openOrderIds(applicantId, this.scopeOf(inputs)),
    );
    if (!outcome.ok) throw pricingError(outcome.failure);
    return this.persistQuote(applicantId, inputs, outcome.cart);
  }

  private scopeOf(inputs: QuoteInputs): OpenOrderScope {
    return inputs.kind === 'SWAP_DELTA' && inputs.swap !== undefined
      ? { kind: 'SWAP_DELTA', applicationId: inputs.swap.applicationId }
      : { kind: 'CART' };
  }

  async persistQuote(applicantId: string, inputs: QuoteInputs, cart: PricedCart) {
    const id = this.deps.ids.next();
    const expiresAt = new Date(this.deps.clock.now().getTime() + QUOTE_TTL_MS);
    await this.deps.orders.insertQuote(
      { id, applicantId, inputs, pricedSha256: cart.pricedSha256, expiresAt },
      cart,
    );
    const fees = cart.lines.filter((l) => l.officialPortalFeeEurCents !== null);
    return {
      quote_id: id,
      catalog: cart.priced.catalog,
      lines: linesView(cart),
      tier1_kind: cart.priced.tier1Kind,
      founding_beta_applied: cart.priced.foundingBetaApplied,
      promo_code: inputs.promoCode,
      promo_status: cart.priced.promoStatus,
      credits_preview: {
        swap_credit_used_eur_cents: Number(cart.priced.totals.swapCreditUsed),
        promo_credit_used_eur_cents: Number(cart.priced.totals.promoCreditUsed),
      },
      ...totalsView(cart.priced.totals),
      official_portal_fees: {
        paid_separately: true,
        known_total_eur_cents: Number(fees.reduce((a, l) => a + (l.officialPortalFeeEurCents ?? 0n), 0n)),
        programs_without_fee_data: cart.lines.length - fees.length,
      },
      priced_sha256: cart.pricedSha256,
      expires_at: expiresAt.toISOString(),
    };
  }

  /** GR-LEG-001 / GR-TAX-023: a refused checkout is logged as REJECTED evidence (own commit), then 403. */
  async assertNonEu(
    buyer: Buyer,
    facts: RequestFacts,
    orderId: string | null,
    cardBinCountry: string | undefined,
  ) {
    const residence = buyer.residenceCountry ?? '';
    if (
      nonEuGate({ residenceCountry: residence, ipCountry: facts.edge.ipCountry, cardBinCountry }) ===
      'ACCEPTED'
    )
      return;
    const written = await this.deps.evidence.appendRejected({
      applicantId: buyer.applicantId,
      orderId,
      ipCountry: facts.edge.ipCountry ?? null,
      cardBinCountry: cardBinCountry ?? null,
      declaredResidency: residence,
      vpnDetected: facts.edge.vpnDetected,
      asn: facts.edge.asn ?? null,
      clientIp: facts.edge.clientIp ?? null,
    });
    // no evidence could be written for an applicant that is gone / mid-deletion or whose row is busy: 409, no 403
    if (written === 'APPLICANT_GONE' || written === 'LOCK_BUSY') throw new ApiError('STATE_CONFLICT');
    throw new ApiError('EU_RESIDENCY_NOT_SUPPORTED');
  }

  logsOf(
    buyer: Buyer,
    facts: RequestFacts,
    body: Pick<CreateOrderRequest, 'attestations' | 'guardian'>,
    locale: CheckoutLogs['locale'],
    cardBinCountry: string | undefined,
  ): CheckoutLogs {
    return {
      locale,
      attestations: body.attestations,
      guardian: body.guardian ?? null,
      clientIp: facts.edge.clientIp ?? null,
      userAgent: facts.userAgent?.slice(0, 256) ?? null,
      ipCountry: facts.edge.ipCountry ?? null,
      cardBinCountry: cardBinCountry ?? null,
      vpnDetected: facts.edge.vpnDetected,
      asn: facts.edge.asn ?? null,
      declaredResidency: buyer.residenceCountry ?? '',
    };
  }

  async createOrder(applicantId: string, body: CreateOrderRequest, facts: RequestFacts) {
    const buyer = await this.buyer(applicantId);
    const quote = await this.deps.orders.findQuote(body.quote_id, applicantId);
    if (quote === undefined) throw new ApiError('NOT_FOUND');
    if (quote.expiresAt.getTime() <= this.deps.clock.now().getTime()) throw new ApiError('QUOTE_EXPIRED');
    assertNotDeleting(buyer);
    await this.assertNonEu(buyer, facts, null, undefined);
    const locale = body.locale ?? buyer.preferredLanguage;
    const minor = buyer.dob !== null && this.deps.isMinor(buyer.dob, this.deps.clock.now());
    assertAttestations(locale, body.attestations, minor, body.guardian);
    await this.closeOpenOrders(applicantId, this.scopeOf(quote.inputs));
    const created = await this.deps.orders.createOrder({
      buyer,
      quote,
      mode: 'STUDENT',
      logs: this.logsOf(buyer, facts, body, locale, undefined),
      requiresGuardian: minor,
      linkTokenSha256: null,
    });
    const order = this.created(created);
    const settled = await this.settleOrder(order, created.kind === 'CREATED' ? created.obligationId : null);
    return {
      order_id: order.id,
      order_ref: order.orderRef,
      status: settled.status,
      priced_sha256: order.pricedSha256,
      gross_eur_cents: Number(order.gross),
      payment_intent_client_secret: settled.clientSecret,
    };
  }

  /** A chargeable order gets its PaymentIntent; a 100% credit order (gross 0) has its ORDER_PAID obligation kicked now. */
  async settleOrder(
    order: OrderView,
    zeroPaidObligationId: string | null,
  ): Promise<{ readonly status: string; readonly clientSecret: string | null }> {
    if (order.gross === 0n) {
      if (zeroPaidObligationId !== null) await this.deps.settle([zeroPaidObligationId]);
      const after = await this.deps.orders.findOrder(order.id);
      return { status: after?.status ?? order.status, clientSecret: null };
    }
    return { status: order.status, clientSecret: await this.mintIntent(order) };
  }

  private created(outcome: Awaited<ReturnType<OrderStore['createOrder']>>): OrderView {
    switch (outcome.kind) {
      case 'QUOTE_EXPIRED':
        throw new ApiError('QUOTE_EXPIRED');
      case 'PRICE_CHANGED':
        throw priceChanged(outcome.cart);
      case 'PRICING_FAILED':
        throw pricingError(outcome.failure);
      case 'APPLICANT_GONE':
        throw new ApiError('STATE_CONFLICT', 'the account is being deleted');
      case 'CREATED':
        return outcome.order;
    }
  }

  /**
   * PaymentIntent for an open order (never inside a database transaction). A vendor outage closes the order again; an
   * intent that cannot be attached (closed, re-priced, deleting, or the attach itself failed) is NEVER left payable:
   * it is cancelled through a durable `CANCEL_INTENT` obligation (M-11), which also refunds it should it win a race.
   */
  async mintIntent(order: OrderView): Promise<string> {
    let minted: { intentId: string; clientSecret: string };
    try {
      if (order.providerPaymentIntentId !== null) {
        // an attached intent is reused as is: its amount is never mutated (M-3)
        const intentId = order.providerPaymentIntentId;
        minted = { intentId, clientSecret: await this.deps.payments.retrieveClientSecret(intentId) };
      } else
        minted = await this.deps.payments.createPaymentIntent({
          orderId: order.id,
          amountCents: order.gross,
          pricedSha256: order.pricedSha256,
          // a fresh intent per attempt: a re-priced order never revives a cancelled intent (review M-3)
          idempotencyKey: `pi:${order.id}:${order.pricedSha256}:${this.deps.ids.next()}`,
        });
    } catch (error) {
      if (!(error instanceof PaymentProviderError)) throw error;
      if (order.status === 'PENDING_PAYMENT') {
        const id = await this.deps.orders.requestClose(order.id, 'OPS');
        if (id !== undefined) await this.deps.settle([id]);
      }
      throw new ApiError('DEPENDENCY_DEGRADED', 'payment provider unavailable');
    }
    const attached = await this.deps.orders
      .attachIntent(order.id, minted.intentId, order.pricedSha256)
      .catch(async (error: unknown) => {
        await this.cancelOrphan(order.id, minted.intentId);
        throw error;
      });
    if (!attached) {
      await this.cancelOrphan(order.id, minted.intentId);
      throw new ApiError('STATE_CONFLICT', 'order is no longer open');
    }
    return minted.clientSecret;
  }

  /**
   * Only a failed DURABLE enqueue is a P0 (the intent is then known to no obligation: the orphan sweep is the net). A
   * failed inline kick is nothing: the obligation exists and the driver runs it.
   */
  private async cancelOrphan(orderId: string, intentId: string): Promise<void> {
    let id: string;
    try {
      id = await this.deps.orders.enqueueCancelIntent(orderId, intentId);
    } catch {
      this.deps.log({ event: 'CANCEL_INTENT_NOT_ENQUEUED', severity: 'P0', orderId, intentId });
      return;
    }
    try {
      await this.deps.settle([id]);
    } catch {
      this.deps.log({ event: 'CANCEL_INTENT_KICK_FAILED', severity: 'P3', orderId, intentId });
    }
  }

  async createParentLink(applicantId: string, body: ParentLinkRequest) {
    const buyer = await this.buyer(applicantId);
    const quote = await this.deps.orders.findQuote(body.quote_id, applicantId);
    if (quote === undefined) throw new ApiError('NOT_FOUND');
    if (quote.expiresAt.getTime() <= this.deps.clock.now().getTime()) throw new ApiError('QUOTE_EXPIRED');
    assertNotDeleting(buyer);
    await this.closeOpenOrders(applicantId, this.scopeOf(quote.inputs));
    const token = randomBytes(32).toString('base64url');
    const order = this.created(
      await this.deps.orders.createOrder({
        buyer,
        quote,
        mode: 'PARENT',
        logs: null,
        requiresGuardian: buyer.dob !== null && this.deps.isMinor(buyer.dob, this.deps.clock.now()),
        linkTokenSha256: tokenSha256(token),
      }),
    );
    const shareUrl = `${this.deps.config.payPublicOrigin}/p/#${token}`;
    if (body.parent_email !== undefined)
      await this.invite(buyer, order, body.parent_email, body.locale, shareUrl);
    return {
      order_id: order.id,
      order_ref: order.orderRef,
      share_url: shareUrl,
      expires_at: order.paymentWindowExpiresAt.toISOString(),
    };
  }

  private async invite(
    buyer: Buyer,
    order: OrderView,
    to: string,
    locale: CheckoutLogs['locale'] | undefined,
    payUrl: string,
  ) {
    const mail = renderParentInvite({
      locale: locale ?? buyer.preferredLanguage,
      studentFullName: buyer.fullNameLatin ?? '',
      grossCents: order.gross,
      approxAzn: (order.gross * 188n + 9_999n) / 10_000n,
      payUrl,
      expiresHours: PARENT_LINK_TTL_MS / 3_600_000,
    });
    try {
      await this.deps.mail.send({
        to,
        subject: mail.subject,
        html: mail.html,
        language: locale ?? buyer.preferredLanguage,
        idempotencyKey: `parent-invite:${order.id}`,
      });
    } catch {
      // the link itself is the product: an undelivered invite never fails the order (the student can share it)
      this.deps.log({ event: 'PARENT_INVITE_UNDELIVERED', severity: 'P3', orderId: order.id });
    }
  }

  async regenerateLink(applicantId: string, orderId: string) {
    const token = randomBytes(32).toString('base64url');
    const outcome = await this.deps.orders.regenerateLink(orderId, applicantId, tokenSha256(token));
    if (outcome.kind === 'NOT_FOUND') throw new ApiError('NOT_FOUND');
    if (outcome.kind === 'STATE_CONFLICT') throw new ApiError('STATE_CONFLICT');
    return {
      order_id: orderId,
      share_url: `${this.deps.config.payPublicOrigin}/p/#${token}`,
      expires_at: outcome.link.expiresAt.toISOString(),
    };
  }

  async order(applicantId: string, orderId: string) {
    const o = await this.deps.orders.findOrder(orderId);
    if (o === undefined || o.applicantId !== applicantId) throw new ApiError('NOT_FOUND');
    return orderView(o);
  }

  /** Q7 replay: the client secret is re-read from the provider, never stored. */
  async replaySecret(applicantId: string, orderId: string): Promise<string | null> {
    const o = await this.deps.orders.findOrder(orderId);
    if (o === undefined || o.applicantId !== applicantId || o.providerPaymentIntentId === null) return null;
    return this.deps.payments.retrieveClientSecret(o.providerPaymentIntentId);
  }

  referrals(applicantId: string) {
    return referralLedgerView(this.deps.orders, applicantId);
  }

  async credits(applicantId: string) {
    const heads = await this.deps.orders.credits(applicantId);
    const total = (type: string, status: string) =>
      Number(
        heads.filter((h) => h.creditType === type && h.status === status).reduce((a, h) => a + h.amount, 0n),
      );
    return {
      credits: heads.map((h) => ({
        id: h.id,
        root_id: h.rootId,
        credit_type: h.creditType,
        status: h.status,
        amount_eur_cents: Number(h.amount),
        reason_code: h.reasonCode,
        expires_at: h.expiresAt.toISOString(),
      })),
      available: {
        swap_credit_eur_cents: total('SWAP_CREDIT', 'AVAILABLE'),
        promo_credit_eur_cents: total('PROMO_CREDIT', 'AVAILABLE'),
      },
    };
  }
}

/** `GET /account/referrals`: the student's own code and what it earned. The 72 h vest is `earned_at + REWARD_VEST_MS`; the season cap is a code constant (GR-TAX-008). No referee is ever named. */
export async function referralLedgerView(orders: Pick<OrderStore, 'referralLedger'>, applicantId: string) {
  const ledger = await orders.referralLedger(applicantId);
  return {
    code: ledger.code,
    season_cap_eur_cents: Number(PROMO_SEASON_CAP_CENTS),
    rewards: ledger.rewards.map((r) => ({
      id: r.id,
      amount_eur_cents: Number(r.amountCents),
      status: r.status,
      season_code: r.seasonCode,
      earned_at: r.earnedAt.toISOString(),
      vests_at: new Date(r.earnedAt.getTime() + REWARD_VEST_MS).toISOString(),
      expires_at: r.expiresAt.toISOString(),
    })),
  };
}

export function orderView(o: OrderView) {
  return {
    order_id: o.id,
    order_ref: o.orderRef,
    status: o.status,
    paid_by_role: o.paidByRole,
    catalog: o.catalogUsed,
    founding_beta_applied: o.foundingBetaApplied,
    promo_code: o.promoCode,
    priced_sha256: o.pricedSha256,
    ...orderTotalsView(o, vatBlockStateOf(o)),
    total_eur: eurAmount(o.gross),
    requires_guardian: o.requiresGuardian,
    payment_window_expires_at: o.paymentWindowExpiresAt.toISOString(),
    paid_at: o.paidAt?.toISOString() ?? null,
    close_reason: o.closeReason,
    items: o.items.map((i) => ({
      item_id: i.id,
      program_id: i.programId,
      admission_season: i.admissionSeason,
      pricing_tier: i.pricingTier,
      unit_price_eur_cents: Number(i.unitPrice),
      discount_eur_cents: Number(i.discount),
      effective_cash_eur_cents: Number(i.effectiveCash),
      refunded_eur_cents: Number(i.refunded),
      item_status: i.itemStatus,
      scenario_a_choice_pending: i.scenarioAChoicePending,
      refund_state: i.refundState,
    })),
  };
}
