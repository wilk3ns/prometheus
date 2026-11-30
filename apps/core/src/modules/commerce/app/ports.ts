import type {
  Attestation,
  AzVatRegime,
  CartItem,
  CloseReason,
  CreditType,
  Guardian,
  Locale,
  OrderStatus,
  PricingCatalog,
  ScenarioAChoice,
} from '@prometheus/contracts';
import type { PricedCart, PricingFailure, PricingOutcome } from '../domain/cart-pricing.js';

export type { PricedCart, PricingFailure, PricingOutcome };

/**
 * Ports of the commerce module (implemented in ../infra over the app_core connection and DBOS `dbos_core`). Every
 * unit of work that moves money or credits is ONE SERIALIZABLE transaction in infra (re-reading prices, promo codes
 * and credit heads inside the transaction and re-running the pure waterfall), so the app layer never sees a
 * transaction handle and can never split a money invariant across two commits.
 */

/** What a checkout needs to know about the buyer (the applicant), read once per request. */
export interface Buyer {
  readonly applicantId: string;
  readonly status: string;
  readonly profileCompleted: boolean;
  readonly residenceCountry: string | null;
  readonly dob: string | null;
  readonly fullNameLatin: string | null;
  readonly personalEmail: string;
  readonly preferredLanguage: Locale;
}

/** Non-price inputs of a priced cart, frozen in `quote.inputs_json` and `order.priced_inputs_json`. */
export interface QuoteInputs {
  readonly kind: 'CART' | 'SWAP_DELTA';
  readonly items: readonly CartItem[];
  readonly promoCode: string | null;
  readonly seasonCode: string;
  /** SWAP_DELTA only: the application being swapped and the cash already paid for it. */
  readonly swap?: {
    readonly applicationId: string;
    readonly oldItemId: string;
    readonly paidCashCents: string;
  };
}

/** Commerce configuration (typed env, see packages/config). */
export interface CommerceConfig {
  readonly catalog: PricingCatalog;
  readonly azVatRegime: AzVatRegime;
  readonly foundingBetaEnabled: boolean;
  readonly vatRegistrations: Readonly<Record<string, { readonly rateBps: bigint }>>;
  readonly seasonCode: string;
  /** `https://pay.prometheus.app` (share links: `${origin}/p/#${token}`). */
  readonly payPublicOrigin: string;
  readonly appPublicOrigin: string;
}

export interface QuoteRow {
  readonly id: string;
  readonly applicantId: string;
  readonly inputs: QuoteInputs;
  readonly pricedSha256: string;
  readonly expiresAt: Date;
}

export interface OrderView {
  readonly id: string;
  readonly orderRef: string;
  readonly applicantId: string | null;
  readonly status: OrderStatus;
  readonly paidByRole: 'STUDENT' | 'PARENT' | null;
  readonly seasonCode: string;
  readonly catalogUsed: PricingCatalog;
  readonly foundingBetaApplied: boolean;
  readonly promoCode: string | null;
  readonly inputs: QuoteInputs;
  readonly pricedSha256: string;
  readonly taxJurisdiction: string;
  readonly azVatRegime: AzVatRegime;
  readonly listSubtotal: bigint;
  readonly tier1Discount: bigint;
  readonly promoDiscount: bigint;
  readonly swapCreditUsed: bigint;
  readonly promoCreditUsed: bigint;
  readonly gross: bigint;
  readonly vat: bigint;
  readonly net: bigint;
  readonly providerPaymentIntentId: string | null;
  readonly requiresGuardian: boolean;
  readonly guardianName: string | null;
  readonly guardianEmail: string | null;
  readonly paymentWindowExpiresAt: Date;
  readonly closeReason: CloseReason | null;
  readonly processingRearmCount: number;
  readonly paidAt: Date | null;
  readonly vos55DeliveredAt: Date | null;
  readonly items: readonly OrderItemView[];
}

export interface OrderItemView {
  readonly id: string;
  readonly programId: string;
  readonly programSeasonSpecId: string;
  readonly admissionSeason: string;
  readonly pricingTier: string;
  readonly unitPrice: bigint;
  readonly discount: bigint;
  readonly effectiveCash: bigint;
  readonly refunded: bigint;
  readonly itemStatus: string;
  readonly scenarioAChoicePending: boolean;
}

export interface CheckoutLogs {
  readonly locale: Locale;
  readonly attestations: readonly Attestation[];
  readonly guardian: Guardian | null;
  readonly clientIp: string | null;
  readonly userAgent: string | null;
  readonly ipCountry: string | null;
  readonly cardBinCountry: string | null;
  readonly vpnDetected: boolean;
  readonly asn: number | null;
  readonly declaredResidency: string;
}

export interface NewOrderRequest {
  readonly buyer: Buyer;
  readonly quote: QuoteRow;
  readonly mode: 'STUDENT' | 'PARENT';
  /** STUDENT: the checkout logs written with the order. PARENT: written later at `/pay/checkout`. */
  readonly logs: CheckoutLogs | null;
  readonly requiresGuardian: boolean;
  /** PARENT: the capability token's SHA-256 (the raw token never reaches the store). */
  readonly linkTokenSha256: string | null;
}

export type NewOrderOutcome =
  | { readonly kind: 'CREATED'; readonly order: OrderView }
  | { readonly kind: 'QUOTE_EXPIRED' }
  /** Review H-1: the quoted swap no longer holds (application changed, item swapped, another delta order). */
  | { readonly kind: 'SWAP_STALE' }
  | { readonly kind: 'SWAP_LOCKED' }
  | { readonly kind: 'PRICE_CHANGED'; readonly cart: PricedCart }
  | { readonly kind: 'PRICING_FAILED'; readonly failure: PricingFailure };

export interface PayLinkView {
  readonly linkId: string;
  readonly orderId: string;
  readonly status: 'ACTIVE' | 'CONSUMED' | 'REVOKED' | 'EXPIRED';
  readonly expiresAt: Date;
}

export type PayCheckoutOutcome =
  | { readonly kind: 'READY'; readonly order: OrderView }
  | {
      readonly kind: 'PRICE_CHANGED';
      readonly order: OrderView;
      readonly repriced: boolean;
      /** M-3: the intent detached by the re-price (to cancel at Stripe), if any. */
      readonly detachedIntentId: string | null;
    }
  | { readonly kind: 'GONE' }
  | { readonly kind: 'PRICING_FAILED'; readonly failure: PricingFailure };

export interface CreditHeadView {
  readonly id: string;
  readonly rootId: string;
  readonly creditType: CreditType;
  readonly status: string;
  readonly amount: bigint;
  readonly seasonCode: string;
  readonly reasonCode: string;
  readonly orderId: string | null;
  readonly expiresAt: Date;
}

/** Orders, quotes, links and the checkout units of work. */
export interface OrderStore {
  readBuyer(applicantId: string): Promise<Buyer | undefined>;
  /** Prices a cart against live wiki / catalog / promo / credit state (AVAILABLE heads + those reserved by `reservedFor`). */
  price(buyer: Buyer, inputs: QuoteInputs, reservedFor: readonly string[]): Promise<PricingOutcome>;
  insertQuote(quote: QuoteRow, cart: PricedCart): Promise<void>;
  findQuote(quoteId: string, applicantId: string): Promise<QuoteRow | undefined>;
  /** SERIALIZABLE: re-price (hash must match the quote), insert order + items, reserve credits, timers, logs, link. */
  createOrder(request: NewOrderRequest): Promise<NewOrderOutcome>;
  /** Stores the PaymentIntent id while the order is still open and has none; false otherwise. */
  attachIntent(orderId: string, intentId: string, pricedSha256: string): Promise<boolean>;
  findOrder(orderId: string): Promise<OrderView | undefined>;
  /** `University — Programme` display names per order item (wiki read; receipts). */
  lineNames(orderId: string): Promise<Map<string, string>>;
  findOrderByIntent(intentId: string): Promise<OrderView | undefined>;
  openOrderIds(applicantId: string): Promise<string[]>;
  /** Paid orders whose VÕS § 55 receipt is not recorded as delivered (its run may still be active). */
  undeliveredReceiptOrderIds(applicantId: string): Promise<string[]>;
  findLink(tokenSha256: string): Promise<PayLinkView | undefined>;
  /** Revokes the active link and inserts a fresh 24 h one (same order, intent and reservation). */
  regenerateLink(orderId: string, applicantId: string, tokenSha256: string): Promise<PayLinkView | undefined>;
  /** SERIALIZABLE `/pay/checkout`: re-validate the price (re-reserve on drift) and write the checkout logs. */
  payCheckout(
    linkId: string,
    confirmedSha256: string,
    logs: CheckoutLogs,
    requiresGuardian: boolean,
  ): Promise<PayCheckoutOutcome>;
  credits(applicantId: string): Promise<CreditHeadView[]>;
}

export type CloseCommit = 'CLOSED' | 'NOT_OPEN';

export type PaidCommit =
  | { readonly kind: 'PAID'; readonly lateSuccess: boolean; readonly applicationIds: readonly string[] }
  | { readonly kind: 'ALREADY_PAID' }
  | { readonly kind: 'LATE_SUCCESS_UNFUNDED' }
  /** Review H-1: a swap-delta payment whose quoted swap no longer holds (nothing was written). */
  | { readonly kind: 'SWAP_STALE' }
  | { readonly kind: 'NOT_PAYABLE'; readonly status: OrderStatus };

export interface PaidFacts {
  /** Vendor card fingerprint; keyed-hashed by the store before it is persisted (fraud dedupe). */
  readonly cardFingerprint: string | null;
  readonly cardBinCountry: string | null;
  readonly payerEmail: string | null;
}

/** Payment lifecycle units of work (WF-01, closeUnpaidOrder, WF-10, WF-18, Stripe dedupe). */
export interface PaymentStore {
  /** Permanent webhook dedupe (`commerce.stripe_event`); true the first time an event id is seen. */
  recordStripeEvent(event: {
    readonly id: string;
    readonly type: string;
    readonly allowlisted: Readonly<Record<string, unknown>>;
  }): Promise<boolean>;
  /** SERIALIZABLE close: only an open order is released (credits AVAILABLE / EXPIRED), CANCELLED and unlinked. */
  closeCommit(orderId: string, reason: CloseReason): Promise<CloseCommit>;
  /** `processing` at the window: +1 re-arm, new window timer +15 min; returns the new re-arm count. */
  rearmProcessing(orderId: string): Promise<number>;
  /** SERIALIZABLE WF-01 commit (incl. the late-success re-reservation of a CANCELLED order). */
  paidCommit(orderId: string, facts: PaidFacts): Promise<PaidCommit>;
  markFailed(orderId: string): Promise<void>;
  /** H-2: after a confirmed full refund: FAILED + credit reservations released (one SERIALIZABLE transaction). */
  failAndRelease(orderId: string): Promise<number>;
  /** Checkout IP country of the order's ACCEPTED Non-EU evidence. */
  checkoutIpCountry(orderId: string): Promise<string | null>;
  /** VÕS § 55: `vos_55_email_delivered_at` + the chained DELIVERY_PROOF row (idempotent per order). */
  recordDelivery(
    orderId: string,
    proof: {
      readonly deliveredAt: Date;
      readonly locale: Locale;
      readonly payerEmail: string | null;
      readonly receipt: Readonly<Record<string, unknown>>;
    },
  ): Promise<boolean>;
  /** WF-10: order DISPUTED, unvested rewards of the order clawed back, 20 h review timer. */
  disputeCommit(orderId: string, disputeId: string): Promise<{ readonly clawedBack: number }>;
  /** WF-18: an ACTIVE link past its expiry becomes EXPIRED; returns its order when that order is still open. */
  expireLink(linkId: string): Promise<string | null>;
}

export type VestOutcome = 'CLAWED_BACK' | 'PENDING_PASSPORT_MRZ' | 'AVAILABLE' | 'APPROVED' | 'NOT_PENDING';

export type SwapOutcome =
  | { readonly kind: 'SWAPPED'; readonly applicationId: string; readonly swapCreditCents: bigint }
  | {
      readonly kind: 'PAYMENT_REQUIRED';
      readonly deltaCents: bigint;
      readonly oldItemId: string;
      readonly paidCashCents: bigint;
    }
  | { readonly kind: 'NOT_FOUND' }
  | { readonly kind: 'LOCKED' }
  | { readonly kind: 'PRICING_FAILED'; readonly failure: PricingFailure };

export type ScenarioAOutcome =
  | { readonly kind: 'DONE'; readonly amountCents: bigint; readonly orderRef: string }
  | { readonly kind: 'NOT_PENDING' };

/** Post-payment units of work: swaps, Scenario A, reward vesting, credit expiry and the U-2 cleanup. */
export interface PostPaymentStore {
  swap(applicantId: string, applicationId: string, item: CartItem): Promise<SwapOutcome>;
  /** The Scenario A item when the choice is still pending (foreign / unknown -> undefined). */
  scenarioAItem(applicantId: string, orderId: string, itemId: string): Promise<OrderItemView | undefined>;
  scenarioACredit(itemId: string): Promise<ScenarioAOutcome>;
  /** Marks the card refund executed (`refunded_eur_cents = effective_cash`, order (partially) refunded). */
  scenarioARefunded(itemId: string): Promise<ScenarioAOutcome>;
  vest(targetId: string, target: 'CREDIT' | 'CAC_PAYOUT'): Promise<VestOutcome>;
  expireCreditRoot(rootId: string): Promise<number>;
  /** U-2: closes nothing (the caller closes open orders first); expires / claws back live credit heads, scrubs the
   *  guardian fields of the remaining orders and returns their ids for compliance redaction. */
  prepareAccountDeletion(applicantId: string): Promise<string[]>;
}

export type CloseOutcome = 'CLOSED' | 'NOT_OPEN' | 'SUCCEEDED_NOOP' | 'PROCESSING_REARMED' | 'CANCEL_FAILED';

/** The durable commerce workflows on DBOS `dbos_core` (deterministic ids = idempotency / single flight). */
export interface CommerceWorkflowsPort {
  /** `close-order:${orderId}:${reason}:${rearm}`; resolves with the outcome. */
  closeUnpaidOrder(orderId: string, reason: CloseReason): Promise<CloseOutcome>;
  /** WF-01 `order-paid:${pi_id}`. */
  orderPaid(intentId: string): Promise<{ readonly workflowId: string; readonly result: Promise<string> }>;
  /** WF-01 `order-paid:zero:${order_id}` (100% SWAP_CREDIT orders). */
  zeroOrderPaid(orderId: string): Promise<{ readonly workflowId: string; readonly result: Promise<string> }>;
  /** WF-07 `scenario-a-exec:${itemId}` (the order id travels as an opaque input). */
  scenarioA(orderId: string, itemId: string, choice: ScenarioAChoice): Promise<string>;
  /** WF-09 `vest:${targetId}`. */
  vest(targetId: string, target: 'CREDIT' | 'CAC_PAYOUT'): Promise<string>;
  /** WF-10 `dispute:${disputeId}`. */
  dispute(disputeId: string, intentId: string): Promise<string>;
  /** True while the asynchronous VÕS § 55 receipt run of an order (`order-receipt:${orderId}`) is still active. */
  receiptPending(orderId: string): Promise<boolean>;
  /** WF-18 `parent-link-expiry:${linkId}`. */
  linkExpiry(linkId: string): Promise<string>;
}
