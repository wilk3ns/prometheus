import { z } from 'zod';
import { Locale } from './identity.js';
import { AdmissionSeason } from './wiki.js';

/**
 * ENG-T4 §4 commerce DTOs (request bodies are strict: unknown members are rejected). Money crosses the wire as
 * integer euro cents (JSON numbers well inside 2^53); internally it is `bigint` only.
 */
const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/, { message: 'must be lower-case hex SHA-256' });
const ProgramId = z.string().min(1).max(160);

/** L4 (TECH_CONSULT-9): the CSPRNG peer-referral code `PRM-XXXXXXXX` and the order reference `PRM-YYYY-XXXXXXXXXX` (no 0, 1, I, O). */
export const PEER_PROMO_CODE_RE = /^PRM-[2-9A-HJ-NP-Z]{8}$/;
export const ORDER_REF_RE = /^PRM-\d{4}-[2-9A-HJ-NP-Z]{10}$/;

export const PricingCatalog = z.enum(['BETA_PRE_VAT', 'OPTION_C_VAT_INCLUSIVE']);
export type PricingCatalog = z.infer<typeof PricingCatalog>;

export const PricingTier = z.enum(['T1', 'T2', 'T3']);
export type PricingTier = z.infer<typeof PricingTier>;

export const AzVatRegime = z.enum(['PRE_STS_BETA', 'POST_STS_INCLUSIVE']);
export type AzVatRegime = z.infer<typeof AzVatRegime>;

export const CreditType = z.enum(['SWAP_CREDIT', 'PROMO_CREDIT']);
export type CreditType = z.infer<typeof CreditType>;

export const OrderStatus = z.enum([
  'PENDING_PAYMENT',
  'PENDING_PARENT',
  'PAID',
  'FAILED',
  'CANCELLED',
  'PARTIALLY_REFUNDED',
  'REFUNDED',
  'DISPUTED',
]);
export type OrderStatus = z.infer<typeof OrderStatus>;

export const CloseReason = z.enum([
  'WINDOW_EXPIRED',
  'LINK_EXPIRED',
  'CART_EDIT',
  'PI_CANCELED',
  'OPS',
  /** ENG-T7 M-Q (ADR-S-T7-21): the vendor reported the capped number of failed confirmations of the order's PaymentIntent in 24 h; the intent was cancelled. */
  'ATTEMPTS_EXHAUSTED',
  /** ENG-T8 M-10: an ops correction made the buyer a minor; an order opened without the guardian's consent is closed, never paid. */
  'MINOR_REATTEST',
]);
export type CloseReason = z.infer<typeof CloseReason>;

export const CartItem = z.strictObject({ program_id: ProgramId, admission_season: AdmissionSeason });
export type CartItem = z.infer<typeof CartItem>;

export const CartQuoteRequest = z.strictObject({
  kind: z.literal('CART').optional(),
  items: z.array(CartItem).min(1).max(8),
  promo_code: z
    .string()
    .regex(/^[A-Za-z0-9_-]{3,64}$/)
    .optional(),
});

/**
 * ENG-T5 section 3.2: the paid-upgrade quote. `swap_quote_inputs` of `POST /applications/:id/swap` (`PAYMENT_REQUIRED`) is
 * exactly this body. No promo code and no Founding Beta exist on a swap delta.
 */
export const SwapDeltaQuoteRequest = z.strictObject({
  kind: z.literal('SWAP_DELTA'),
  application_id: z.uuid(),
  program_ids: z.array(ProgramId).length(1),
  admission_season: AdmissionSeason,
});

/** `swap_quote_inputs` of the `PAYMENT_REQUIRED` swap answer: the same schema, so the client can post it back verbatim (TECH_CONSULT-10 Q1). */
export const SwapQuoteInputs = SwapDeltaQuoteRequest;
export type SwapQuoteInputs = z.infer<typeof SwapQuoteInputs>;

/** The 200 body of `POST /applications/:id/swap` when the upgrade is a paid one (S-3). */
export const SwapPaymentRequiredResponse = z.strictObject({
  result: z.literal('PAYMENT_REQUIRED'),
  swap_quote_inputs: SwapQuoteInputs,
  delta_eur_cents: z.int().positive(),
});
export type SwapPaymentRequiredResponse = z.infer<typeof SwapPaymentRequiredResponse>;

export const QuoteRequest = z.union([CartQuoteRequest, SwapDeltaQuoteRequest]);
export type QuoteRequest = z.infer<typeof QuoteRequest>;
export type SwapDeltaQuoteRequest = z.infer<typeof SwapDeltaQuoteRequest>;

/** One checkbox the payer ticked: the COPY-U1 key and the SHA-256 of the exact string shown (GR-LEG-005). */
export const Attestation = z.strictObject({ copy_key: z.string().min(1).max(128), copy_sha256: Sha256Hex });
export type Attestation = z.infer<typeof Attestation>;

export const Guardian = z.strictObject({
  name: z.string().trim().min(2).max(200),
  email: z.email().max(254),
});
export type Guardian = z.infer<typeof Guardian>;

/**
 * A Turnstile token of action `checkout`, one per attempt (also after a 409). Needed exactly when the quote is campaign-priced: without a
 * valid one the answer is `403 TURNSTILE_FAILED`.
 */
const TurnstileToken = z.string().min(1).max(2048);

export const CreateOrderRequest = z.strictObject({
  quote_id: z.uuid(),
  /** Locale of the attestation strings shown (defaults to the applicant's preferred language). */
  locale: Locale.optional(),
  attestations: z.array(Attestation).min(1).max(6),
  guardian: Guardian.optional(),
  turnstile_token: TurnstileToken.optional(),
});
export type CreateOrderRequest = z.infer<typeof CreateOrderRequest>;

export const ParentLinkRequest = z.strictObject({
  quote_id: z.uuid(),
  /** Optional: the invite (`email.parent_pay_invite.*`) is sent to this address; it is never stored. */
  parent_email: z.email().max(254).optional(),
  locale: Locale.optional(),
  /**
   * ENG-T7 M-Q (R4c M-18): without it, a cart that already has a live parent link answers "link exists" (nothing is minted, the link already sent keeps working). With `replace: true` the earlier
   * open order and its link are closed and a new order and link are minted. A `parent_email` is only used when a link is minted (the mail carries the token the server never keeps).
   */
  replace: z.boolean().optional(),
  turnstile_token: TurnstileToken.optional(),
});
export type ParentLinkRequest = z.infer<typeof ParentLinkRequest>;

/** 256-bit capability token (43 base64url chars), in the BODY only (never in a URL or a log). */
export const PayToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const PayResolveRequest = z.strictObject({ token: PayToken });

/**
 * Why a parent link answers 410 LINK_GONE (T7 M-0.2, M-A3 gap b): `PAID` = the order this link paid is settled (the payer may be told it is done), `EXPIRED` = anything else (window
 * over, link revoked or consumed without a payment, order closed, unknown token). It is the `detail` of the problem and says nothing about a person.
 */
export const PAY_LINK_GONE_REASONS = ['PAID', 'EXPIRED'] as const;
export type PayLinkGoneReason = (typeof PAY_LINK_GONE_REASONS)[number];

/** `POST /pay/status` (T7 M-0.2, M-A3 gap c): the parent's own paid-status read, by the same capability token; the answer is one of these and nothing else. */
export const PayStatusRequest = z.strictObject({ token: PayToken });
export const PAY_STATUS_STATES = ['OPEN', 'PAID', 'EXPIRED'] as const;
export type PayStatusState = (typeof PAY_STATUS_STATES)[number];

export const PayCheckoutRequest = z.strictObject({
  token: PayToken,
  locale: Locale,
  priced_sha256: Sha256Hex,
  attestations: z.array(Attestation).min(1).max(6),
  guardian: Guardian.optional(),
  /** The paying parent's receipt address (optional; defaults to the guardian email, then none). */
  payer_email: z.email().max(254).optional(),
  idempotency_key: z.uuid(),
});
export type PayCheckoutRequest = z.infer<typeof PayCheckoutRequest>;

export const PayDeclineHelpRequest = z.strictObject({
  decline_code: z
    .string()
    .regex(/^[a-z0-9_]{1,64}$/)
    .optional(),
  locale: Locale,
});

export const SwapRequest = z.strictObject({ new_program_id: ProgramId, admission_season: AdmissionSeason });
export type SwapRequest = z.infer<typeof SwapRequest>;

export const ScenarioAChoiceRequest = z.strictObject({ choice: z.enum(['SWAP_CREDIT', 'CARD_REFUND']) });
export type ScenarioAChoice = z.infer<typeof ScenarioAChoiceRequest>['choice'];

/** Totals shown to the payer (and returned with 409 PRICE_CHANGED). */
export const OrderTotals = z.strictObject({
  list_subtotal_eur_cents: z.int(),
  tier1_discount_eur_cents: z.int(),
  promo_discount_eur_cents: z.int(),
  swap_credit_used_eur_cents: z.int(),
  promo_credit_used_eur_cents: z.int(),
  gross_eur_cents: z.int(),
  vat_eur_cents: z.int(),
  net_eur_cents: z.int(),
  approx_azn: z.int(),
  vat_block_state: z
    .enum(['BETA_BANK_WITHHOLDING_NOTICE', 'VAT_18_INCLUDED_BADGE', 'VAT_INCLUDED'])
    .nullable(),
});
export type OrderTotals = z.infer<typeof OrderTotals>;

/**
 * `GET /api/v1/public/price-quote?tiers=T1,T2,T3&residence=AZ` (ENG-T7 M-0.2b): the landing page's Smart Bundle / price card. Anonymous, no personal data, cacheable: the SAME pricing waterfall
 * as the cart (`priceCart`) over the catalog price table, for 1..10 applications of the named university tiers. A cart below the initial-order minimum is the cart's own refusal
 * (`MIN_CART_2_APPS_115_EUR`), so the landing and the checkout can never disagree.
 */
export const PublicPriceQuoteQuery = z.strictObject({
  tiers: z.string().regex(/^T[123](,T[123]){0,9}$/),
  residence: z
    .string()
    .regex(/^[A-Z]{2}$/)
    .optional(),
});
export type PublicPriceQuoteQuery = z.infer<typeof PublicPriceQuoteQuery>;
