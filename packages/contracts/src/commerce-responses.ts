import { z } from 'zod';
import {
  CloseReason,
  OrderStatus,
  OrderTotals,
  PAY_STATUS_STATES,
  PricingCatalog,
  PricingTier,
} from './commerce.js';
import { AdmissionSeason } from './wiki.js';
import { PublicCampaign } from './admin-campaigns.js';

/**
 * ENG-T7 M-Q: the RESPONSE schemas of the student commerce routes (the request bodies live in `commerce.ts`). The web app validates what the server answers against these, and the
 * server's own integration tests parse every real response with them (strict: an undeclared member fails), so the two sides cannot drift apart again. Money is integer euro cents.
 */

const QuoteLine = z.strictObject({
  program_id: z.string(),
  admission_season: AdmissionSeason,
  program_name: z.string(),
  university_name: z.string(),
  pricing_tier: PricingTier,
  unit_price_eur_cents: z.int(),
  tier1_discount_eur_cents: z.int(),
  promo_discount_eur_cents: z.int(),
  effective_cash_eur_cents: z.int(),
  official_portal_fee_eur_cents: z.int().nullable(),
});

/** `POST /api/v1/cart/quote` 201. The quote is valid until `expires_at` (`409 QUOTE_EXPIRED` after it; `409 PRICE_CHANGED` when the price moved before the order). */
export const CartQuoteResponse = z.strictObject({
  quote_id: z.uuid(),
  catalog: PricingCatalog,
  lines: z.array(QuoteLine),
  /** ADR-S-T7-23b: 'CAMPAIGN' is what the server sends; 'FOUNDING_BETA' is accepted until R4 removes it with `founding_beta_applied`. */
  tier1_kind: z.enum(['CAMPAIGN', 'FOUNDING_BETA', 'BUNDLE_10', 'BUNDLE_15', 'NONE']),
  founding_beta_applied: z.boolean(),
  /** The campaign discounting this quote (null: none applies to this cart). Optional only until R4 makes it required. */
  campaign: PublicCampaign.nullable().optional(),
  promo_code: z.string().nullable(),
  promo_status: z.enum([
    'NONE',
    'APPLIED',
    'UNKNOWN_CODE',
    'INACTIVE',
    'SELF_REFERRAL',
    'BLOCKED_BY_CAMPAIGN',
    'BLOCKED_BY_FOUNDING_BETA',
    'NOT_ELIGIBLE',
  ]),
  credits_preview: z.strictObject({
    swap_credit_used_eur_cents: z.int(),
    promo_credit_used_eur_cents: z.int(),
  }),
  ...OrderTotals.shape,
  official_portal_fees: z.strictObject({
    paid_separately: z.literal(true),
    known_total_eur_cents: z.int(),
    programs_without_fee_data: z.int(),
  }),
  priced_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  expires_at: z.iso.datetime(),
});
export type CartQuoteResponse = z.infer<typeof CartQuoteResponse>;

/** The idempotent replay of `POST /cart/quote` (same Idempotency-Key): only these members are stored; post the same quote id again or ask for a new quote. */
export const CartQuoteReplayResponse = CartQuoteResponse.pick({
  quote_id: true,
  priced_sha256: true,
  gross_eur_cents: true,
  expires_at: true,
});
export type CartQuoteReplayResponse = z.infer<typeof CartQuoteReplayResponse>;

/**
 * The order ids this request closed because it replaced them (a cart edit supersedes every earlier unpaid order of the same kind, and with it a parent link that was already sent): the client says so.
 * Empty when nothing was open.
 */
const ReplacedOrderIds = z.array(z.uuid());

/**
 * Where the card step of an order stands (founder directive 2026-12-17, Stripe idempotency point 4):
 *  READY         the PaymentIntent is attached; `payment_intent_client_secret` is the one to confirm
 *  CONFIRMING    the payment provider did not answer the create (timeout, 5xx, lost response, conflict, rate limit). The order is STILL OPEN with no secret yet; the server retries the SAME request
 *                (bounded, backed off, within the payment window and never beyond 24 h) and adopts the intent Stripe may already have made. Ask again with `POST /orders/:id/payment-session` or read
 *                the order (`payment_state` NOT_STARTED while it has no intent) until a secret arrives; the order is closed only by a definite refusal or by the end of that horizon (`close_reason`)
 *  NOT_REQUIRED  `gross_eur_cents` is 0: no card, the server settles the order
 */
export const INTENT_STATES = ['READY', 'CONFIRMING', 'NOT_REQUIRED'] as const;
export const IntentState = z.enum(INTENT_STATES);
export type IntentState = z.infer<typeof IntentState>;

/**
 * `POST /api/v1/orders` 201. `payment_intent_client_secret` is null for an order that needs no card (`gross_eur_cents` 0, fully covered by credits: it is settled by the server, `status` is
 * `PAID` once the settlement ran, or still `PENDING_PAYMENT` for a moment: read the order). A card order's secret is the one to confirm (null while `intent_state` is `CONFIRMING`), now and again after a decline: use the same order.
 */
export const CreateOrderResponse = z.strictObject({
  order_id: z.uuid(),
  order_ref: z.string(),
  status: OrderStatus,
  priced_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  gross_eur_cents: z.int(),
  payment_intent_client_secret: z.string().nullable(),
  intent_state: IntentState,
  replaced_order_ids: ReplacedOrderIds,
});
export type CreateOrderResponse = z.infer<typeof CreateOrderResponse>;

export const PARENT_LINK_RESPONSE_STATES = ['CREATED', 'EXISTS'] as const;

/**
 * `POST /api/v1/orders/parent-link` 201. `CREATED`: a new order and link, `share_url` carries the capability token (shown once: the server never stores or replays it). `EXISTS`: the same cart
 * already has a live parent link; nothing was minted, `share_url` is null (the token is not recoverable: ask for `replace` to mint another). An idempotent replay of a `CREATED` answer is `EXISTS`.
 */
export const ParentLinkResponse = z.strictObject({
  order_id: z.uuid(),
  order_ref: z.string(),
  expires_at: z.iso.datetime(),
  link_state: z.enum(PARENT_LINK_RESPONSE_STATES),
  share_url: z.string().nullable(),
  replaced_order_ids: ReplacedOrderIds,
});
export type ParentLinkResponse = z.infer<typeof ParentLinkResponse>;

/** `POST /api/v1/orders/:id/share-link/regenerate` 201: a fresh token for the same order; the earlier link stops working. */
export const ShareLinkRegenerateResponse = z.strictObject({
  order_id: z.uuid(),
  /** Null on an idempotent replay (the token is never stored). */
  share_url: z.string().nullable(),
  expires_at: z.iso.datetime(),
});
export type ShareLinkRegenerateResponse = z.infer<typeof ShareLinkRegenerateResponse>;

export const ORDER_KINDS = ['CART', 'SWAP_DELTA'] as const;

/**
 * Where the payment of an order stands, as far as the server's own records know (it never asks the vendor on a read):
 *  NOT_STARTED      open, no PaymentIntent attached yet
 *  AWAITING_PAYMENT open self-pay order with a PaymentIntent, no failed confirmation in the last 24 h
 *  AWAITING_PARENT  open parent order (the parent pays on the pay. screen)
 *  DECLINED         open, and the vendor reported a failed confirmation in the last 24 h: confirm the SAME order again (`POST /orders/:id/payment-session`)
 *  PROCESSING       open, and a payment of it is processing at the vendor (the close was deferred for it): watch the order
 *  PAID             PAID, PARTIALLY_REFUNDED or DISPUTED
 *  REFUNDED         fully refunded
 *  CLOSED           FAILED or CANCELLED: nothing is owed, nothing is charged (`close_reason` says why)
 */
export const ORDER_PAYMENT_STATES = [
  'NOT_STARTED',
  'AWAITING_PAYMENT',
  'AWAITING_PARENT',
  'DECLINED',
  'PROCESSING',
  'PAID',
  'REFUNDED',
  'CLOSED',
] as const;
export const OrderPaymentState = z.enum(ORDER_PAYMENT_STATES);
export type OrderPaymentState = z.infer<typeof OrderPaymentState>;

/** The live state of an order's parent link, never the token. `EXPIRED` is also reported for an ACTIVE link whose `expires_at` has passed. */
export const ParentLinkState = z.strictObject({
  state: z.enum(['ACTIVE', 'CONSUMED', 'REVOKED', 'EXPIRED']),
  created_at: z.iso.datetime(),
  expires_at: z.iso.datetime(),
});
export type ParentLinkState = z.infer<typeof ParentLinkState>;

const OrderItemRead = z.strictObject({
  item_id: z.uuid(),
  program_id: z.string(),
  admission_season: AdmissionSeason,
  program_name: z.string(),
  university_name: z.string(),
  pricing_tier: PricingTier,
  unit_price_eur_cents: z.int(),
  discount_eur_cents: z.int(),
  effective_cash_eur_cents: z.int(),
  refunded_eur_cents: z.int(),
  item_status: z.enum(['ACTIVE', 'SWAPPED_PRE_PREFILL', 'CREDITED_INELIGIBLE', 'REFUND_PENDING', 'REFUNDED']),
  scenario_a_choice_pending: z.boolean(),
  refund_state: z.string(),
});

/** The programme an open SWAP_DELTA order is buying (it has no items until it is paid). */
const SwapTarget = z.strictObject({
  program_id: z.string(),
  admission_season: AdmissionSeason,
  program_name: z.string(),
  university_name: z.string(),
});

/** Failed confirmations the vendor reported for the order in the last 24 h, against the cap at which the order is closed (`close_reason` `ATTEMPTS_EXHAUSTED`). */
const Attempts = z.strictObject({
  failed_confirms_24h: z.int(),
  max_failed_confirms_24h: z.int(),
  remaining: z.int(),
});

/** The campaign an order was priced under: what the receipt and the order list show. */
export const OrderCampaign = PublicCampaign.pick({ code: true, label_key: true, percent: true });
export type OrderCampaign = z.infer<typeof OrderCampaign>;

/** `GET /api/v1/orders/:id` and every entry of `GET /api/v1/orders`: one order of the signed-in applicant. */
export const OrderRead = z.strictObject({
  order_id: z.uuid(),
  order_ref: z.string(),
  kind: z.enum(ORDER_KINDS),
  status: OrderStatus,
  /** True while the order can still be paid (`PENDING_PAYMENT` / `PENDING_PARENT`). */
  is_open: z.boolean(),
  payment_state: OrderPaymentState,
  paid_by_role: z.enum(['STUDENT', 'PARENT']).nullable(),
  catalog: PricingCatalog,
  founding_beta_applied: z.boolean(),
  /** The campaign terms this order was priced under, frozen (null: none). No availability fields. Optional only until R4 makes it required. */
  campaign: OrderCampaign.nullable().optional(),
  promo_code: z.string().nullable(),
  priced_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  ...OrderTotals.shape,
  total_eur: z.string(),
  requires_guardian: z.boolean(),
  created_at: z.iso.datetime(),
  payment_window_expires_at: z.iso.datetime(),
  paid_at: z.iso.datetime().nullable(),
  close_reason: CloseReason.nullable(),
  items: z.array(OrderItemRead),
  swap_target: SwapTarget.nullable(),
  parent_link: ParentLinkState.nullable(),
  attempts: Attempts,
});
export type OrderRead = z.infer<typeof OrderRead>;

/**
 * `GET /api/v1/orders` (owner only): every open order of the applicant first (newest first), then the most recent settled ones (PAID, PARTIALLY_REFUNDED, DISPUTED, REFUNDED; at most 10).
 * `current_open_order_id` is the one open CART order a reload should restore (there is at most one: a new cart supersedes the earlier), null when there is none; an open SWAP_DELTA order
 * of an application is in `orders` with `kind` `SWAP_DELTA`.
 */
export const OrderListResponse = z.strictObject({
  current_open_order_id: z.uuid().nullable(),
  orders: z.array(OrderRead),
});
export type OrderListResponse = z.infer<typeof OrderListResponse>;

/**
 * `POST /api/v1/orders/:id/payment-session` 200: the card payment of an OPEN self-pay order, to confirm again on the same order after a decline or a reload (never mint a second order for a cart that
 * already has one). 409 `PAYMENT_IN_PROGRESS` while a payment of it is processing or has succeeded; 409 `STATE_CONFLICT` for an order that is not an open self-pay order; 429
 * `PAYMENT_ATTEMPTS_EXHAUSTED` once the cap of failed confirmations is reached.
 */
export const PaymentSessionResponse = z.strictObject({
  order_id: z.uuid(),
  status: OrderStatus,
  gross_eur_cents: z.int(),
  payment_intent_client_secret: z.string().nullable(),
  intent_state: IntentState,
  attempts: Attempts,
});
export type PaymentSessionResponse = z.infer<typeof PaymentSessionResponse>;

/** `POST /api/v1/pay/status` 200 (the parent's own read by capability token). */
export const PayStatusResponse = z.strictObject({
  state: z.enum(PAY_STATUS_STATES),
  order_ref: z.string().nullable(),
});
export type PayStatusResponse = z.infer<typeof PayStatusResponse>;
