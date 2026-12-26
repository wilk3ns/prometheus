import { createHash, randomBytes } from 'node:crypto';
import {
  ApiError,
  type CartItem,
  type CreateOrderRequest,
  type OrderTotals,
  type ParentLinkRequest,
  type QuoteRequest,
} from '@prometheus/contracts';
import {
  PaymentProviderError,
  type BotProtectionPort,
  type EdgeContext,
  type PaymentPort,
  type RateLimitPort,
} from '@prometheus/infra-ports';
import type { HoldOrigin } from '../domain/campaign-hold.js';
import type { ClockPort, IdGen } from '@prometheus/kernel';
import {
  FAILED_CONFIRM_CAP,
  FAILED_CONFIRM_WINDOW_MS,
  PAYMENT_ROUTE_BUDGET_PER_MIN,
  PROMO_SEASON_CAP_CENTS,
  QUOTE_TTL_MS,
  PARENT_LINK_TTL_MS,
  REWARD_VEST_MS,
  SETTLED_ORDERS_IN_LIST,
} from '../domain/rules.js';
import { holdConflicts, purchaseRefusalCode, type HoldConflict } from '../domain/purchase-holds.js';
import type { PricedOrder } from '../domain/pricing.js';
import { publicCampaignView } from './campaign-view.js';
import { assertAttestations, renderParentInvite } from './copy-bound.js';
import { assertNotDeleting, refusalBeforeClose } from './checkout-guards.js';
import type { IntentMinter, MintOutcome } from './intent-minter.js';
import { attemptsView, orderRead, programIdsOfOrder } from './order-read.js';
import type {
  Buyer,
  CheckoutLogs,
  InviteMailPort,
  CommerceConfig,
  FailedConfirm,
  OrderReadPort,
  NewOrderOutcome,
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
 * this layer runs the gates that need request context (attestations, minor guardian) and the vendor calls that must
 * never run inside a database transaction (Stripe, mail). The payer's location is recorded, never judged.
 */
export interface CheckoutServiceDeps {
  readonly orders: OrderStore;
  /** The student's read side: holds, the order list, parent link state and the failed confirmations. */
  readonly reads: OrderReadPort;
  /** Runs the freshly enqueued settlement obligations now (best effort; the driver is the backstop). */
  readonly settle: (obligationIds: readonly string[]) => Promise<void>;
  readonly payments: PaymentPort;
  /** Per-applicant budget on the routes that reach the payment vendor (R1b M-29). */
  readonly rateLimit: RateLimitPort;
  /** The one place an order gets its PaymentIntent (and what an unknown vendor outcome does). */
  readonly intents: IntentMinter;
  readonly bot: BotProtectionPort;
  /** The client address of a request, reduced to what the campaign's address cap counts. */
  readonly originOf: (clientIp: string | undefined) => HoldOrigin;
  readonly mail: InviteMailPort;
  readonly ids: IdGen;
  readonly clock: ClockPort;
  readonly config: CommerceConfig;
  readonly isMinor: (dob: string, nowUtc: Date) => boolean;
  readonly log: (event: Record<string, unknown>) => void;
}

/** `Retry-After` of `ORDER_CLOSING_IN_PROGRESS` (ENG-T8 A1 H-6). */
const ORDER_CLOSING_RETRY_AFTER_SECONDS = 2;

/** The Turnstile action a checkout token is minted for. */
export const TURNSTILE_CHECKOUT_ACTION = 'checkout';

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

const profileCompletionRequired = (): ApiError =>
  new ApiError('PROFILE_COMPLETION_REQUIRED', '/profile/completion');

const paymentInProgress = (): ApiError =>
  new ApiError('PAYMENT_IN_PROGRESS', 'a previous payment is still being processed');

export type IntentState = 'READY' | 'CONFIRMING' | 'NOT_REQUIRED';

function intentView(out: MintOutcome): { clientSecret: string | null; intentState: IntentState } {
  return out.kind === 'READY'
    ? { clientSecret: out.clientSecret, intentState: 'READY' }
    : { clientSecret: null, intentState: 'CONFIRMING' };
}

export const tokenSha256 = (token: string): string =>
  createHash('sha256').update(token, 'utf8').digest('hex');

export class CheckoutService {
  constructor(private readonly deps: CheckoutServiceDeps) {}

  private async buyer(applicantId: string): Promise<Buyer> {
    const b = await this.deps.orders.readBuyer(applicantId);
    if (b === undefined || !b.profileCompleted || b.residenceCountry === null || b.minorNoticePending)
      throw profileCompletionRequired();
    return b;
  }

  /**
   * Cart edits supersede earlier unpaid orders: they are closed (CART_EDIT) before the new order reserves credits. A CART
   * closes open CARTs only; a SWAP_DELTA closes only the open SWAP_DELTA of the SAME application (ENG-T5 section 3.1).
   * Here go the ones the vendor has to be asked about. A CART order without an intent is closed by the new order's own
   * transaction, which also refuses (409) while any earlier CART order is still open (ENG-T8 A1 H-6).
   */
  private async closeOpenOrders(applicantId: string, scope: OpenOrderScope): Promise<string[]> {
    const open = await this.deps.orders.openOrders(applicantId, scope);
    const targets = scope.kind === 'CART' ? open.filter((o) => o.hasIntent) : open;
    const requested: string[] = [];
    for (const { id } of targets) {
      const obligationId = await this.deps.orders.requestClose(id, 'CART_EDIT');
      if (obligationId !== undefined) requested.push(obligationId);
    }
    if (requested.length > 0) await this.deps.settle(requested);
    else return targets.map((t) => t.id);
    const targeted = new Set(targets.map((t) => t.id));
    const left = (await this.deps.orders.openOrders(applicantId, scope)).filter((o) => targeted.has(o.id));
    // a close that could not finish yet keeps its order open: the cart cannot change now
    if (left.some((o) => o.paying) || (scope.kind !== 'CART' && left.length > 0)) {
      throw paymentInProgress();
    }
    const stillOpen = new Set(left.map((o) => o.id));
    return targets.map((t) => t.id).filter((id) => !stillOpen.has(id));
  }

  /**
   * ENG-T7 M-Q (R4c H-1): a programme + season the applicant already bought, or has in another open order this request does not replace, is not bought twice. 409 with a stable code and the
   * offending programme ids; the store re-checks it inside the order's transaction (the unique hold index is the backstop for two concurrent orders).
   * The holds are read BEFORE the orders that would be replaced: an order created between the two reads is then in neither, never held but not replaceable.
   */
  private async assertNotHeld(
    applicantId: string,
    items: readonly CartItem[],
    scope: OpenOrderScope,
  ): Promise<void> {
    const holds = await this.deps.reads.holds(applicantId);
    const replaced = await this.deps.orders.openOrderIds(applicantId, scope);
    const conflicts = holdConflicts(holds, items, new Set(replaced));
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

  async quote(applicantId: string, request: QuoteRequest, facts: RequestFacts) {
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
    await this.assertNotHeld(applicantId, inputs.items, this.scopeOf(inputs));
    const outcome = await this.deps.orders.price(buyer, inputs, reserved, this.originOf(facts));
    if (!outcome.ok) throw pricingError(outcome.failure);
    return this.persistQuote(applicantId, inputs, outcome.cart);
  }

  private originOf(facts: RequestFacts): HoldOrigin {
    return this.deps.originOf(facts.edge.clientIp);
  }

  /**
   * ADR-S-T8-11 item 1: whether this request passed the Turnstile check. A vendor round trip, so it runs before every transaction;
   * the store refuses a campaign seat without it.
   */
  private async humanVerified(token: string | undefined, facts: RequestFacts): Promise<boolean> {
    if (token === undefined) return false;
    return this.deps.bot.verify({
      token,
      remoteIp: facts.edge.clientIp,
      action: TURNSTILE_CHECKOUT_ACTION,
    });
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
      {
        id,
        applicantId,
        inputs,
        pricedSha256: cart.pricedSha256,
        expiresAt,
      },
      cart,
    );
    const fees = cart.lines.filter((l) => l.officialPortalFeeEurCents !== null);
    return {
      quote_id: id,
      catalog: cart.priced.catalog,
      lines: linesView(cart),
      tier1_kind: cart.priced.tier1Kind,
      campaign: cart.appliedCampaign === null ? null : publicCampaignView(cart.appliedCampaign),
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

  /** 429 RATE_LIMITED + Retry-After once an applicant exceeds the per-minute budget of a vendor-facing route. */
  private async budget(applicantId: string, route: 'order' | 'payment-session'): Promise<void> {
    const rate = await this.deps.rateLimit.hit(
      `app-${route}:${applicantId}`,
      PAYMENT_ROUTE_BUDGET_PER_MIN,
      60,
    );
    if (!rate.allowed)
      throw new ApiError('RATE_LIMITED', undefined, { retryAfterSeconds: rate.retryAfterSeconds });
  }

  async createOrder(applicantId: string, body: CreateOrderRequest, facts: RequestFacts) {
    await this.budget(applicantId, 'order');
    const buyer = await this.buyer(applicantId);
    const quote = await this.deps.orders.findQuote(body.quote_id, applicantId);
    if (quote === undefined) throw new ApiError('NOT_FOUND');
    if (quote.expiresAt.getTime() <= this.deps.clock.now().getTime()) throw new ApiError('QUOTE_EXPIRED');
    assertNotDeleting(buyer);
    const locale = body.locale ?? buyer.preferredLanguage;
    const minor = buyer.dob !== null && this.deps.isMinor(buyer.dob, this.deps.clock.now());
    assertAttestations(locale, body.attestations, minor, body.guardian);
    const humanVerified = await this.humanVerified(body.turnstile_token, facts);
    const origin = this.originOf(facts);
    const replaced = await this.clearTheWay(buyer, quote, origin, humanVerified);
    const { order, obligationId, closedOrderIds } = this.created(
      await this.deps.orders.createOrder({
        buyer,
        quote,
        mode: 'STUDENT',
        logs: this.logsOf(buyer, facts, body, locale, undefined),
        requiresGuardian: minor,
        linkTokenSha256: null,
        origin,
        humanVerified,
      }),
    );
    const settled = await this.settleOrder(order, obligationId);
    return {
      order_id: order.id,
      order_ref: order.orderRef,
      status: settled.status,
      priced_sha256: order.pricedSha256,
      gross_eur_cents: Number(order.gross),
      payment_intent_client_secret: settled.clientSecret,
      intent_state: settled.intentState,
      replaced_order_ids: [...replaced, ...closedOrderIds],
    };
  }

  /** A chargeable order gets its PaymentIntent (or is CONFIRMING: the vendor did not answer and the server keeps retrying the same request); a 100% credit order (gross 0) has its ORDER_PAID obligation kicked now. */
  async settleOrder(
    order: OrderView,
    zeroPaidObligationId: string | null,
  ): Promise<{
    readonly status: string;
    readonly clientSecret: string | null;
    readonly intentState: IntentState;
  }> {
    if (order.gross === 0n) {
      if (zeroPaidObligationId !== null) await this.deps.settle([zeroPaidObligationId]);
      const after = await this.deps.orders.findOrder(order.id);
      return { status: after?.status ?? order.status, clientSecret: null, intentState: 'NOT_REQUIRED' };
    }
    return { status: order.status, ...intentView(await this.deps.intents.mint(order)) };
  }

  /**
   * What runs between the request's own checks and the order transaction, on both create paths: every refusal that can be known now comes
   * first, then the orders the new one replaces are closed. Returns the ids of those closed.
   */
  private async clearTheWay(
    buyer: Buyer,
    quote: QuoteRow,
    origin: HoldOrigin,
    humanVerified: boolean,
  ): Promise<string[]> {
    const scope = this.scopeOf(quote.inputs);
    await this.assertAttemptsLeft(buyer.applicantId);
    await this.assertNotHeld(buyer.applicantId, quote.inputs.items, scope);
    const refused = await refusalBeforeClose(this.deps.orders, {
      buyer,
      quote,
      scope,
      origin,
      humanVerified,
    });
    if (refused !== undefined) this.refuse(refused);
    return this.closeOpenOrders(buyer.applicantId, scope);
  }

  private created(outcome: NewOrderOutcome): Extract<NewOrderOutcome, { kind: 'CREATED' }> {
    return outcome.kind === 'CREATED' ? outcome : this.refuse(outcome);
  }

  /** The one mapping of a refused create to its error. */
  private refuse(outcome: Exclude<NewOrderOutcome, { kind: 'CREATED' }>): never {
    switch (outcome.kind) {
      case 'ORDER_CLOSING':
        throw new ApiError('ORDER_CLOSING_IN_PROGRESS', 'a previous order is still being closed', {
          retryAfterSeconds: ORDER_CLOSING_RETRY_AFTER_SECONDS,
        });
      case 'PAYMENT_PENDING':
        throw paymentInProgress();
      case 'QUOTE_EXPIRED':
        throw new ApiError('QUOTE_EXPIRED');
      case 'HUMAN_CHECK_REQUIRED':
        throw new ApiError('TURNSTILE_FAILED');
      case 'PROGRAM_HELD':
        throw purchaseRefusal(outcome.conflicts);
      case 'PRICE_CHANGED':
        throw priceChanged(outcome.cart);
      case 'PRICING_FAILED':
        throw pricingError(outcome.failure);
      case 'APPLICANT_GONE':
        throw new ApiError('STATE_CONFLICT', 'the account is being deleted');
      case 'MINOR_NOTICE_PENDING':
        throw profileCompletionRequired();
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

  async createParentLink(applicantId: string, body: ParentLinkRequest, facts: RequestFacts) {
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
    const humanVerified = await this.humanVerified(body.turnstile_token, facts);
    const origin = this.originOf(facts);
    const replaced = await this.clearTheWay(buyer, quote, origin, humanVerified);
    const token = randomBytes(32).toString('base64url');
    const { order, closedOrderIds } = this.created(
      await this.deps.orders.createOrder({
        buyer,
        quote,
        mode: 'PARENT',
        logs: null,
        requiresGuardian: buyer.dob !== null && this.deps.isMinor(buyer.dob, this.deps.clock.now()),
        linkTokenSha256: tokenSha256(token),
        origin,
        humanVerified,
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
      replaced_order_ids: [...replaced, ...closedOrderIds],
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
    await this.budget(applicantId, 'payment-session');
    const o = await this.deps.orders.findOrder(orderId);
    if (o === undefined || o.applicantId !== applicantId) throw new ApiError('NOT_FOUND');
    // the cap answers first: an order that was closed BY the cap says so (429 + Retry-After), not a generic conflict
    const failed = await this.failedWithin24h(applicantId);
    this.assertBelowCap(failed);
    if (o.status !== 'PENDING_PAYMENT' || o.paidByRole !== 'STUDENT' || o.gross === 0n) {
      throw new ApiError('STATE_CONFLICT', 'the order is not an open card payment');
    }
    if (o.providerPaymentIntentId !== null) {
      // a vendor read that fails leaves the order exactly as it is (open, its intent attached): the client asks again
      const facts = await this.deps.payments
        .retrievePaymentFacts(o.providerPaymentIntentId)
        .catch((error: unknown) => {
          throw error instanceof PaymentProviderError
            ? new ApiError('DEPENDENCY_DEGRADED', 'payment provider unavailable', { retryAfterSeconds: 5 })
            : error;
        });
      if (facts.status === 'processing' || facts.status === 'succeeded') {
        throw new ApiError('PAYMENT_IN_PROGRESS', 'a payment for this order is being processed');
      }
      if (facts.status === 'canceled') throw new ApiError('STATE_CONFLICT', 'the payment was cancelled');
    }
    const minted = intentView(await this.deps.intents.mint(o));
    return {
      order_id: o.id,
      status: o.status,
      gross_eur_cents: Number(o.gross),
      payment_intent_client_secret: minted.clientSecret,
      intent_state: minted.intentState,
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
