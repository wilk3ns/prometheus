import type { HoldOrigin } from '../domain/campaign-hold.js';
import type {
  Attestation,
  AzVatRegime,
  CampaignLabelKey,
  CartItem,
  CloseReason,
  CreditType,
  Guardian,
  Locale,
  OrderStatus,
  PricingCatalog,
  ScenarioAChoice,
  SwapQuoteInputs,
} from '@prometheus/contracts';
import type { TxScope } from '@prometheus/db';
import type { PricedCart, PricingFailure, PricingOutcome } from '../domain/cart-pricing.js';
import type { HoldConflict, ProgramHold } from '../domain/purchase-holds.js';
import type { RefundState } from '../domain/refund-state.js';

export type { PricedCart, PricingFailure, PricingOutcome };

/**
 * Ports of the commerce module (implemented in ../infra over the app_core connection). Every unit of work that moves
 * money or credits is ONE `commerceTx` (READ COMMITTED under the L0 mutex, re-reading prices, promo codes and credit
 * heads inside the transaction and re-running the pure waterfall), so the app layer never sees a transaction handle
 * and can never split a money invariant across two commits. Settlement itself (payment, close, refund, dispute) is
 * the obligation machine in ../settlement.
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
  /** `identity.applicant.deletion_requested_at IS NOT NULL`: the account is being deleted (U-2). */
  readonly deletionRequested: boolean;
  /** `identity.applicant.minor_reack_required_at IS NOT NULL`: an ops correction made the buyer a minor who has not answered the minor notice (ENG-T8 M-10). */
  readonly minorNoticePending: boolean;
}

/** Non-price inputs of a priced cart, frozen in `quote.inputs_json` and `order.priced_inputs_json`. */
export interface QuoteInputs {
  readonly kind: 'CART' | 'SWAP_DELTA';
  readonly items: readonly CartItem[];
  readonly promoCode: string | null;
  readonly seasonCode: string;
  /** Frozen with the ORDER only (`priced_inputs_json.matched_profile_version`); absent on a quote. */
  readonly matchedProfileVersion?: number;
  /**
   * SWAP_DELTA only. A quote carries just `applicationId`; the order freezes the facts the price was derived from
   * (`oldItemId`, `E`, `N`, `delta`) so rule 10 of T-PAID never has to re-derive a price.
   */
  readonly swap?: {
    readonly applicationId: string;
    readonly oldItemId?: string;
    readonly oldEntitledCents?: string;
    readonly newPriceCents?: string;
    readonly deltaCents?: string;
  };
}

/** Which open orders a checkout supersedes: a CART edit closes open CARTs, a swap quote only its own open SWAP_DELTA. */
export type OpenOrderScope =
  { readonly kind: 'CART' } | { readonly kind: 'SWAP_DELTA'; readonly applicationId: string };

/** Commerce configuration (typed env, see packages/config). */
export interface CommerceConfig {
  readonly catalog: PricingCatalog;
  readonly azVatRegime: AzVatRegime;
  /** `CAMPAIGNS_ENABLED`: the operator's campaign kill switch. */
  readonly campaignsEnabled: boolean;
  readonly vatTin: Readonly<Partial<Record<'AZ' | 'KZ' | 'GE' | 'UZ' | 'UA', string>>>;
  readonly seasonCode: string;
  /** `https://pay.prometheusedu.eu` (share links: `${origin}/p/#${token}`). */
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

/** What an order remembers of its campaign: which one, and the percent it was priced at. */
export interface OrderCampaignRef {
  readonly id: string;
  readonly code: string;
  readonly labelKey: CampaignLabelKey;
  readonly pct: number;
}

export interface OrderView {
  readonly id: string;
  readonly orderRef: string;
  readonly applicantId: string | null;
  readonly status: OrderStatus;
  readonly paidByRole: 'STUDENT' | 'PARENT' | null;
  readonly seasonCode: string;
  readonly catalogUsed: PricingCatalog;
  /** The campaign the order was priced under, with its terms frozen at create (null: none). */
  readonly campaign: OrderCampaignRef | null;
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
  readonly orderKind: 'CART' | 'SWAP_DELTA';
  readonly swapFromOrderItemId: string | null;
  readonly swapTargetApplicationId: string | null;
  /** M6: the VAT credit-note reduction of the order so far (moves with SUCCEEDED partial refunds). */
  readonly vatCreditNote: bigint;
  readonly processingRearmCount: number;
  /** `commerce.order.created_at`: when the price (and the matched profile version) was frozen. */
  readonly createdAt: Date;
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
  /** Where the item's refund money is (derived from its refund obligations; `NONE` when it has none). */
  readonly refundState: RefundState;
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
  /** Where the request comes from, for the campaign's address cap. */
  readonly origin: HoldOrigin;
  /** A Turnstile check of this request passed: without it the order takes no campaign seat (ADR-S-T8-11 item 1). */
  readonly humanVerified: boolean;
}

export interface OpenOrderState {
  readonly id: string;
  readonly hasIntent: boolean;
  /** Money is moving: a close saw its intent `processing`, or found it succeeded and handed it to the paid commit. */
  readonly paying: boolean;
}

export type NewOrderOutcome =
  | {
      readonly kind: 'CREATED';
      readonly order: OrderView;
      /** The zero-gross order's `ORDER_PAID` obligation to kick (no PaymentIntent is ever minted for it). */
      readonly obligationId: string | null;
      /** Earlier open CART orders (no intent) this creation closed in the same transaction. */
      readonly closedOrderIds: readonly string[];
    }
  /** An earlier open CART order is still being closed, or has its intent being created (409, retry shortly). */
  | { readonly kind: 'ORDER_CLOSING' }
  /** An earlier open CART order is being paid (a pending `ORDER_PAID`): it is neither closed nor replaced. */
  | { readonly kind: 'PAYMENT_PENDING' }
  | { readonly kind: 'HUMAN_CHECK_REQUIRED' }
  | { readonly kind: 'QUOTE_EXPIRED' }
  /** ENG-T7 M-Q: a programme of the quote is already held by a paid order, or by an open order the new one does not replace (re-checked in the order's transaction after the buyer lock). */
  | { readonly kind: 'PROGRAM_HELD'; readonly conflicts: readonly HoldConflict[] }
  /** The buyer is mid-deletion (U-2): no new order. */
  | { readonly kind: 'APPLICANT_GONE' }
  /** The buyer became a minor by an ops correction and has not answered the minor notice (ENG-T8 M-10): no new order. */
  | { readonly kind: 'MINOR_NOTICE_PENDING' }
  | { readonly kind: 'PRICE_CHANGED'; readonly cart: PricedCart }
  | { readonly kind: 'PRICING_FAILED'; readonly failure: PricingFailure };

export interface ProgramFacts {
  readonly programName: string;
  readonly universityName: string;
  /** The programme's official page (`wiki.program.official_program_url`). */
  readonly sourceUrl: string;
}

export interface PayLinkView {
  readonly linkId: string;
  readonly orderId: string;
  readonly status: 'ACTIVE' | 'CONSUMED' | 'REVOKED' | 'EXPIRED';
  readonly expiresAt: Date;
}

export type PayCheckoutOutcome =
  | { readonly kind: 'READY'; readonly order: OrderView; readonly obligationId: string | null }
  | { readonly kind: 'GONE' }
  /** The confirmed price is not the order's frozen one, or the order is closing / the payer is mid-deletion. */
  | { readonly kind: 'STATE_CONFLICT' }
  | { readonly kind: 'PRICING_FAILED'; readonly failure: PricingFailure };

export type RegenOutcome =
  | { readonly kind: 'REGENERATED'; readonly link: PayLinkView }
  | { readonly kind: 'NOT_FOUND' }
  | { readonly kind: 'STATE_CONFLICT' };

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

/** A referral reward as the student's ledger shows it: ONE earned reward (the root of its credit chain), never the referee. */
export interface ReferralRewardView {
  readonly id: string;
  readonly amountCents: bigint;
  /** The status of the newest head of the chain (`PENDING_VEST` until the 72 h vest, then `AVAILABLE` ... `CONSUMED`; `CLAWED_BACK` after a refund). */
  readonly status: string;
  readonly seasonCode: string;
  readonly earnedAt: Date;
  readonly expiresAt: Date;
}

export interface ReferralLedgerView {
  /** The student's own `PRM-XXXXXXXX` code, minted on their first paid order; `null` before it. */
  readonly code: string | null;
  readonly rewards: readonly ReferralRewardView[];
}

/** Orders, quotes, links and the checkout units of work (every multi-row write is one `commerceTx` under L0). */
export interface OrderStore {
  readBuyer(applicantId: string): Promise<Buyer | undefined>;
  /** Prices a cart against live wiki / catalog / promo / credit state (AVAILABLE heads + those reserved by `reservedFor`). */
  price(
    buyer: Buyer,
    inputs: QuoteInputs,
    reservedFor: readonly string[],
    origin: HoldOrigin,
  ): Promise<PricingOutcome>;
  insertQuote(quote: QuoteRow, cart: PricedCart): Promise<void>;
  findQuote(quoteId: string, applicantId: string): Promise<QuoteRow | undefined>;
  /** T-CREATE: re-price (hash must match the quote), insert order + items, reserve credits, timers, logs, link. */
  createOrder(request: NewOrderRequest): Promise<NewOrderOutcome>;
  /** T-ATTACH: stores the PaymentIntent id under L0 iff the order is open, not closing, and the CAS holds. */
  attachIntent(orderId: string, intentId: string, pricedSha256: string): Promise<boolean>;
  /** Enqueues (and returns the id of) the order's single `CLOSE_ORDER` obligation; `undefined` when not open. */
  requestClose(orderId: string, reason: CloseReason): Promise<string | undefined>;
  /**
   * The attempt number of the order's next PaymentIntent create: how many intents of this order were already
   * written off through a `CANCEL_INTENT` obligation (a durable row). It feeds the create's idempotency key, so a restart re-derives the SAME key.
   */
  intentAttemptNo(orderId: string): Promise<number>;
  /** Enqueues `CANCEL_INTENT` for a PaymentIntent that must never be paid (an orphan of a failed attach). */
  enqueueCancelIntent(orderId: string, intentId: string): Promise<string>;
  findOrder(orderId: string): Promise<OrderView | undefined>;
  findOrderByIntent(intentId: string): Promise<OrderView | undefined>;
  openOrderIds(applicantId: string, scope?: OpenOrderScope): Promise<string[]>;
  /** The same orders with what a replacement needs to know about each. */
  openOrders(applicantId: string, scope: OpenOrderScope): Promise<OpenOrderState[]>;
  findLink(tokenSha256: string): Promise<PayLinkView | undefined>;
  /** Public Wiki names of programmes (PII-free): what the payer's lines show beside the ids. */
  programFacts(programIds: readonly string[]): Promise<ReadonlyMap<string, ProgramFacts>>;
  /** The same link by its id (a read; the telemetry engine asks whether a nonce's link is still the live one). */
  findLinkById(linkId: string): Promise<PayLinkView | undefined>;
  /** T-REGEN: revokes the active link, inserts a fresh one and moves the order window (<= 3 revocations, <= 48 h). */
  regenerateLink(orderId: string, applicantId: string, tokenSha256: string): Promise<RegenOutcome>;
  /** T-PAYCHECKOUT (S-2b): honours the confirmed offer (no re-price) and writes the checkout logs. */
  payCheckout(
    linkId: string,
    confirmedSha256: string,
    logs: CheckoutLogs,
    requiresGuardian: boolean,
    payerEmail: string | null,
  ): Promise<PayCheckoutOutcome>;
  credits(applicantId: string): Promise<CreditHeadView[]>;
  /** The student's referral code and the rewards it earned (newest first, bounded). */
  referralLedger(applicantId: string): Promise<ReferralLedgerView>;
}

export type SwapOutcome =
  | {
      readonly kind: 'SWAPPED';
      readonly swapKind: 'EQUAL' | 'DOWNGRADE' | 'SWAP_DELTA_WAIVED';
      readonly closedApplicationId: string;
      readonly applicationId: string;
      readonly orderItemId: string;
      readonly newPriceCents: bigint;
      readonly swapCreditCents: bigint;
    }
  | { readonly kind: 'NOT_FOUND' }
  /** The application is past its pre-submission window, locked, or its item is no longer ACTIVE. */
  | { readonly kind: 'SWAP_LOCKED' }
  /** Disputed lineage, mid-deletion applicant, unpaid / refunded order, or an already-held target programme. */
  | { readonly kind: 'STATE_CONFLICT'; readonly detail: string }
  | { readonly kind: 'OUT_OF_CATALOG' | 'DEADLINE_BUFFER' }
  /** `N - E >= 50` (S-3): a `SWAP_DELTA` order must be quoted and paid first. Nothing was written. */
  | {
      readonly kind: 'PAYMENT_REQUIRED';
      readonly quoteInputs: SwapQuoteInputs;
      readonly deltaCents: bigint;
    };

/** The pre-submission swap unit of work (`T-SWAP`, one `commerceTx`: L0, L1, L2, L4, L5, then the ledger). */
export interface SwapStore {
  swap(applicantId: string, applicationId: string, target: CartItem): Promise<SwapOutcome>;
}

export type VestOutcome =
  | 'CLAWED_BACK'
  | 'PENDING_PASSPORT_MRZ'
  | 'AVAILABLE'
  | 'APPROVED'
  | 'NOT_PENDING'
  /** CFO guard 2: unresolved lineages would drop the order below 2 apps / EUR 115: vesting is re-armed (+24 h). */
  | 'REARMED';

/**
 * What a re-armed `REWARD_VEST_72H` timer carries from one fire to the next (architect ruling 4): how often the hold was re-read, when it began
 * (epoch seconds of its first re-arm), which pages already went out, and the logical time of this fire (`atMs`: the timer's own due time, so a
 * time-travelling IT and a late sweep both see the hold age the timer says; the store never goes below its clock).
 */
export interface VestState {
  readonly rearm: number;
  readonly stalledSinceS: number | null;
  readonly alerted: { readonly d14: boolean; readonly d30: boolean };
  readonly atMs?: number;
}

/**
 * The payload key that exists ONLY on a guard-2 hold (a re-armed `REWARD_VEST_72H`; the first 72 h timer never carries it). A head-resolution
 * event pulls forward only timers that carry it, so the first timer keeps its full 72 h and a refund/dispute in the window still claws back.
 */
export const VEST_HOLD_MARKER = 'stalled_since';

export const FRESH_VEST: VestState = { rearm: 0, stalledSinceS: null, alerted: { d14: false, d30: false } };

/** Post-payment units of work that stay in M-A: reward vesting and credit expiry (swaps / Scenario A are T5 / M-B). */
export interface PostPaymentStore {
  vest(targetId: string, target: 'CREDIT' | 'CAC_PAYOUT', state?: VestState): Promise<VestOutcome>;
  expireCreditRoot(rootId: string): Promise<number>;
}

export type ScenarioAOutcome =
  | {
      readonly kind: 'CHOSEN';
      readonly choice: ScenarioAChoice;
      readonly itemStatus: 'REFUNDED' | 'REFUND_PENDING';
      /** SWAP_CREDIT minted (`A` for SWAP_CREDIT, the retained `M` for CARD_REFUND), cents. */
      readonly swapCreditCents: bigint;
      /** Cents sent back to the card (`K`); `0n` for the SWAP_CREDIT choice. */
      readonly cardRefundCents: bigint;
      readonly applicationId: string | null;
      /**
       * FO-T6-1: a card refund is an approval request, never a send. NULL for SWAP_CREDIT. The legs wait `AWAITING_APPROVAL`; nothing is
       * kicked here (the approval transaction arms and kicks them).
       */
      readonly refundApprovalRequestId: string | null;
    }
  | { readonly kind: 'NOT_FOUND' }
  /** Disputed lineage (`lineageDisputed`): the T7 Ops unlock is the only way out. */
  | { readonly kind: 'SWAP_LOCKED' }
  /** Nothing refundable for the chosen path (`A <= 0` or `K <= 0`). */
  | { readonly kind: 'REFUND_NOT_ALLOWED' }
  | {
      readonly kind: 'STATE_CONFLICT';
      readonly detail: string;
      /** `NOT_PENDING`: the choice was made (or the item settled) another way, which is benign for the 14-day timer; the others are anomalies. */
      readonly reason: 'NOT_PENDING' | 'ACCOUNT_DELETING' | 'LINEAGE_UNREADABLE';
    };

/**
 * The Scenario A unit of work (`T-SCEN`, one `commerceTx`): `L0, L1 + referrers, L2 lineage orders, L4, L5, L6, L8, L9`. The ratified order is
 * `L0 -> L1 -> L2 -> L3 -> {L4 -> L5 | L6}` (architect ruling 2026-12-16): a driver commit may take L4 / L5 after its own L6 fence only because
 * L0 is held first; outside L0, L6 is never taken while L4 / L5 are held.
 */
export interface ScenarioAStore {
  choose(
    applicantId: string,
    orderId: string,
    itemId: string,
    choice: ScenarioAChoice,
    /** Who chose: the student, or the 14-day auto-resolve (which opens a pending request, never a refund). */
    origin: 'BUYER' | 'AUTO_14D',
  ): Promise<ScenarioAOutcome>;
  /** The 14-day timer: chooses for a buyer who did not (see `KyselyScenarioAStore.autoResolve`). */
  autoResolve(itemId: string, rearm: number): Promise<'RESOLVED' | 'REARMED' | 'NOOP' | 'ESCALATED'>;
}

/**
 * What the settlement handlers ask of the e-mail outbox (TC-26 section 1): commerce owns this shape, the composition root adapts it to
 * the msg module's enqueuer (commerce never sends mail itself). `group` makes the rows one RECEIPT delivery group (VÕS § 55 only).
 */
export interface MailOutboxRequest {
  /** Stable per message: a replayed settlement inserts nothing. */
  readonly idempotencyKey: string;
  readonly applicantId: string | null;
  readonly orderId: string;
  readonly group?: { readonly key: string };
  readonly recipient: { readonly role: 'APPLICANT' | 'GUARDIAN' | 'PAYER'; readonly email: string };
  readonly templateKey: string;
  readonly locale: Locale;
  /** Public facts only; the address, the name and the snapshot are read by the renderer at send time. */
  readonly payload: Readonly<Record<string, string>>;
}

export interface MailOutboxPort {
  /** Runs INSIDE the caller's transaction. */
  enqueueIn(tx: TxScope, request: MailOutboxRequest): Promise<'ENQUEUED' | 'DUPLICATE'>;
}

/**
 * The direct, non-durable mail of a checkout: the parent pay invite carries the pay link (a bearer secret in the URL fragment) and so can
 * never sit in an outbox payload. Best effort by design (the student can share the link): the composition root adapts the transport.
 */
export interface InviteMailPort {
  send(mail: {
    readonly to: string;
    readonly subject: string;
    readonly html: string;
    readonly language: Locale;
    readonly idempotencyKey: string;
  }): Promise<void>;
}

/** The newest parent link of an order, as a read (the token hash never leaves the store). */
export interface OrderLinkRow {
  readonly orderId: string;
  readonly status: PayLinkView['status'];
  readonly createdAt: Date;
  readonly expiresAt: Date;
}

/** One `payment_intent.payment_failed` the vendor reported for a PaymentIntent of the applicant's orders. */
export interface FailedConfirm {
  readonly orderId: string;
  readonly receivedAt: Date;
}

/** The student's read side (ENG-T7 M-Q): plain reads outside the L0 unit of work, always scoped by the applicant. */
export interface OrderReadPort {
  /** Every programme an open or paid order of the applicant keeps (`commerce.order_hold`). */
  holds(applicantId: string): Promise<ProgramHold[]>;
  /** All open orders (newest first) and the `settledLimit` most recent settled ones. */
  listOrders(applicantId: string, settledLimit: number): Promise<OrderView[]>;
  latestLinks(orderIds: readonly string[]): Promise<ReadonlyMap<string, OrderLinkRow>>;
  /** Failed confirmations of the applicant's orders since `since` (oldest first). */
  failedConfirms(applicantId: string, since: Date): Promise<FailedConfirm[]>;
}
