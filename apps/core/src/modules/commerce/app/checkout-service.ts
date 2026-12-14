import { piCreateKey } from '../domain/stripe-keys.js';
import { createHash, randomBytes } from 'node:crypto';
import {
  ApiError,
  type CartItem,
  type CreateOrderRequest,
  type OrderTotals,
  type ParentLinkRequest,
  type QuoteRequest,
} from '@prometheus/contracts';
import { PaymentProviderError, type EdgeContext, type PaymentPort } from '@prometheus/infra-ports';
import type { ClockPort, IdGen } from '@prometheus/kernel';
import {
  FAILED_CONFIRM_CAP,
  FAILED_CONFIRM_WINDOW_MS,
  PROMO_SEASON_CAP_CENTS,
  QUOTE_TTL_MS,
  PARENT_LINK_TTL_MS,
  REWARD_VEST_MS,
  SETTLED_ORDERS_IN_LIST,
  nonEuGate,
} from '../domain/rules.js';
import { holdConflicts, purchaseRefusalCode, type HoldConflict } from '../domain/purchase-holds.js';
import type { PricedOrder } from '../domain/pricing.js';
import { assertAttestations, renderParentInvite } from './copy-bound.js';
import { assertNotDeleting } from './checkout-guards.js';
import { attemptsView, orderRead, programIdsOfOrder } from './order-read.js';
import type {
  Buyer,
  CheckoutLogs,
  InviteMailPort,
  CommerceConfig,
  FailedConfirm,
  OrderReadPort,
  OrderStore,
  OpenOrderScope,
  OrderView,
  PricedCart,
  PricingFailure,
  QuoteInputs,
  QuoteRow,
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
  /** The student's read side: holds, the order list, parent link state and the failed confirmations. */
  readonly reads: OrderReadPort;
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

/** The stable 409 of a held programme (`PROGRAM_ALREADY_PURCHASED` wins over `PROGRAM_IN_OPEN_ORDER`), naming every offending programme. */
export function purchaseRefusal(conflicts: readonly HoldConflict[]): ApiError {
  return new ApiError(purchaseRefusalCode(conflicts), undefined, {
    purchaseConflicts: conflicts.map((c) => ({ ...c })),
  });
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
  private async closeOpenOrders(applicantId: string, scope: OpenOrderScope): Promise<string[]> {
    const requested: string[] = [];
    const replaced = await this.deps.orders.openOrderIds(applicantId, scope);
    for (const id of replaced) {
      const obligationId = await this.deps.orders.requestClose(id, 'CART_EDIT');
      if (obligationId !== undefined) requested.push(obligationId);
    }
    if (requested.length === 0) return replaced;
    await this.deps.settle(requested);
    // a close that could not finish yet (a payment is processing) keeps its order open: the cart cannot change now
    if ((await this.deps.orders.openOrderIds(applicantId, scope)).length > 0) {
      throw new ApiError('PAYMENT_IN_PROGRESS', 'a previous payment is still being processed');
    }
    return replaced;
  }

  /**
   * ENG-T7 M-Q (R4c H-1): a programme + season the applicant already bought, or has in another open order this request does not replace, is not bought twice. 409 with a stable code and the
   * offending programme ids; the store re-checks it inside the order's transaction (the unique hold index is the backstop for two concurrent orders).
   */
  private async assertNotHeld(
    applicantId: string,
    items: readonly CartItem[],
    replaced: readonly string[],
  ): Promise<void> {
    const conflicts = holdConflicts(await this.deps.reads.holds(applicantId), items, new Set(replaced));
    if (conflicts.length > 0) throw purchaseRefusal(conflicts);
  }

  /** ADR-S-T7-21: at the cap of failed confirmations in 24 h (counted over all the applicant's orders) no new card attempt starts; `Retry-After` is when the oldest relevant failure ages out. */
  private async failedWithin24h(applicantId: string) {
    const now = this.deps.clock.now();
    return this.deps.reads.failedConfirms(applicantId, new Date(now.getTime() - FAILED_CONFIRM_WINDOW_MS));
  }

  async assertAttemptsLeft(applicantId: string): Promise<void> {
    this.assertBelowCap(await this.failedWithin24h(applicantId));
  }

  private assertBelowCap(failed: readonly FailedConfirm[]): void {
    if (failed.length < FAILED_CONFIRM_CAP) return;
    const pivot = failed[failed.length - FAILED_CONFIRM_CAP]?.receivedAt ?? this.deps.clock.now();
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((pivot.getTime() + FAILED_CONFIRM_WINDOW_MS - this.deps.clock.now().getTime()) / 1000),
    );
    throw new ApiError('PAYMENT_ATTEMPTS_EXHAUSTED', undefined, { retryAfterSeconds });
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
    const reserved = await this.deps.orders.openOrderIds(applicantId, this.scopeOf(inputs));
    await this.assertNotHeld(applicantId, inputs.items, reserved);
    const outcome = await this.deps.orders.price(buyer, inputs, reserved);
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
    await this.assertAttemptsLeft(applicantId);
    await this.assertNotHeld(
      applicantId,
      quote.inputs.items,
      await this.deps.orders.openOrderIds(applicantId, this.scopeOf(quote.inputs)),
    );
    const replaced = await this.closeOpenOrders(applicantId, this.scopeOf(quote.inputs));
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
      replaced_order_ids: replaced,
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
      case 'PROGRAM_HELD':
        throw purchaseRefusal(outcome.conflicts);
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
      } else {
        // DETERMINISTIC from durable state (never a random nonce): a restart or a lost response retries with the SAME key
        // and the SAME params, so Stripe replays the one intent. A re-priced order has another hash, and an intent we wrote
        // off (a CANCEL_INTENT row) bumps the attempt number: neither revives a cancelled intent (review M-3).
        const attempt = await this.deps.orders.intentAttemptNo(order.id);
        minted = await this.deps.payments.createPaymentIntent({
          orderId: order.id,
          amountCents: order.gross,
          pricedSha256: order.pricedSha256,
          idempotencyKey: piCreateKey(order.id, order.pricedSha256, attempt),
        });
      }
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

  /**
   * M-18: the same cart asking for a parent link again is answered by the open parent order it already has, while its link is live (nothing is minted, so no token exists to return). Only a different
   * cart (another price hash), or an explicit `replace`, closes that order and mints a new link.
   */
  private async reusableParentOrder(applicantId: string, quote: QuoteRow): Promise<OrderView | undefined> {
    if (quote.inputs.kind !== 'CART') return undefined;
    const open: OrderView[] = [];
    for (const id of await this.deps.orders.openOrderIds(applicantId, { kind: 'CART' })) {
      const o = await this.deps.orders.findOrder(id);
      if (o !== undefined && o.status === 'PENDING_PARENT' && o.pricedSha256 === quote.pricedSha256)
        open.push(o);
    }
    const links = await this.deps.reads.latestLinks(open.map((o) => o.id));
    const now = this.deps.clock.now().getTime();
    return open.find((o) => {
      const link = links.get(o.id);
      return link?.status === 'ACTIVE' && link.expiresAt.getTime() > now;
    });
  }

  async createParentLink(applicantId: string, body: ParentLinkRequest) {
    const buyer = await this.buyer(applicantId);
    const quote = await this.deps.orders.findQuote(body.quote_id, applicantId);
    if (quote === undefined) throw new ApiError('NOT_FOUND');
    if (quote.expiresAt.getTime() <= this.deps.clock.now().getTime()) throw new ApiError('QUOTE_EXPIRED');
    assertNotDeleting(buyer);
    if (body.replace !== true) {
      const existing = await this.reusableParentOrder(applicantId, quote);
      if (existing !== undefined) {
        return {
          order_id: existing.id,
          order_ref: existing.orderRef,
          expires_at: existing.paymentWindowExpiresAt.toISOString(),
          link_state: 'EXISTS' as const,
          share_url: null,
          replaced_order_ids: [] as string[],
        };
      }
    }
    await this.assertAttemptsLeft(applicantId);
    await this.assertNotHeld(
      applicantId,
      quote.inputs.items,
      await this.deps.orders.openOrderIds(applicantId, this.scopeOf(quote.inputs)),
    );
    const replaced = await this.closeOpenOrders(applicantId, this.scopeOf(quote.inputs));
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
      expires_at: order.paymentWindowExpiresAt.toISOString(),
      link_state: 'CREATED' as const,
      share_url: shareUrl,
      replaced_order_ids: replaced,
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

  /** The order read of one order of the applicant: the programme names, the parent link's state (never its token) and the failed confirmations of the last 24 h. */
  private async readOf(orders: readonly OrderView[], applicantId: string) {
    const since = new Date(this.deps.clock.now().getTime() - FAILED_CONFIRM_WINDOW_MS);
    const [failed, links, names] = await Promise.all([
      this.deps.reads.failedConfirms(applicantId, since),
      this.deps.reads.latestLinks(orders.filter((o) => o.paidByRole === 'PARENT').map((o) => o.id)),
      this.deps.orders.programFacts([...new Set(orders.flatMap(programIdsOfOrder))]),
    ]);
    const now = this.deps.clock.now();
    return orders.map((o) =>
      orderRead(o, {
        names,
        link: links.get(o.id),
        failedConfirms: failed.filter((f) => f.orderId === o.id).length,
        now,
      }),
    );
  }

  async order(applicantId: string, orderId: string) {
    const o = await this.deps.orders.findOrder(orderId);
    if (o === undefined || o.applicantId !== applicantId) throw new ApiError('NOT_FOUND');
    const [read] = await this.readOf([o], applicantId);
    if (read === undefined) throw new ApiError('NOT_FOUND');
    return read;
  }

  /** `GET /orders`: every open order, then the latest settled ones. The current open order is the newest open CART order (a cart edit closes the earlier ones, so there is at most one). */
  async listOrders(applicantId: string) {
    const list = await this.deps.reads.listOrders(applicantId, SETTLED_ORDERS_IN_LIST);
    const orders = await this.readOf(list, applicantId);
    return {
      current_open_order_id: orders.find((o) => o.is_open && o.kind === 'CART')?.order_id ?? null,
      orders,
    };
  }

  /**
   * M-21: the card payment of an OPEN self-pay order again (after a decline or a reload) on the SAME order and PaymentIntent. Refused for an order that is not an open self-pay order, while a payment
   * of it is processing, and once the applicant is at the cap of failed confirmations.
   */
  async paymentSession(applicantId: string, orderId: string) {
    const o = await this.deps.orders.findOrder(orderId);
    if (o === undefined || o.applicantId !== applicantId) throw new ApiError('NOT_FOUND');
    // the cap answers first: an order that was closed BY the cap says so (429 + Retry-After), not a generic conflict
    const failed = await this.failedWithin24h(applicantId);
    this.assertBelowCap(failed);
    if (o.status !== 'PENDING_PAYMENT' || o.paidByRole !== 'STUDENT' || o.gross === 0n) {
      throw new ApiError('STATE_CONFLICT', 'the order is not an open card payment');
    }
    if (o.providerPaymentIntentId !== null) {
      const facts = await this.deps.payments.retrievePaymentFacts(o.providerPaymentIntentId);
      if (facts.status === 'processing' || facts.status === 'succeeded') {
        throw new ApiError('PAYMENT_IN_PROGRESS', 'a payment for this order is being processed');
      }
      if (facts.status === 'canceled') throw new ApiError('STATE_CONFLICT', 'the payment was cancelled');
    }
    return {
      order_id: o.id,
      status: o.status,
      gross_eur_cents: Number(o.gross),
      payment_intent_client_secret: await this.mintIntent(o),
      attempts: attemptsView(failed.filter((f) => f.orderId === o.id).length),
    };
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
