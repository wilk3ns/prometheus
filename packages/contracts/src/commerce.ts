import { z } from 'zod';
import { Locale } from './identity.js';
import { AdmissionSeason } from './wiki.js';

/**
 * ENG-T4 §4 commerce DTOs (request bodies are strict: unknown members are rejected). Money crosses the wire as
 * integer euro cents (JSON numbers well inside 2^53); internally it is `bigint` only.
 */
const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/, { message: 'must be lower-case hex SHA-256' });
const ProgramId = z.string().min(1).max(160);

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

export const CloseReason = z.enum(['WINDOW_EXPIRED', 'LINK_EXPIRED', 'CART_EDIT', 'PI_CANCELED', 'OPS']);
export type CloseReason = z.infer<typeof CloseReason>;

export const CartItem = z.strictObject({ program_id: ProgramId, admission_season: AdmissionSeason });
export type CartItem = z.infer<typeof CartItem>;

export const QuoteRequest = z.strictObject({
  items: z.array(CartItem).min(1).max(8),
  promo_code: z
    .string()
    .regex(/^[A-Za-z0-9_-]{3,64}$/)
    .optional(),
});
export type QuoteRequest = z.infer<typeof QuoteRequest>;

/** One checkbox the payer ticked: the COPY-U1 key and the SHA-256 of the exact string shown (GR-LEG-005). */
export const Attestation = z.strictObject({ copy_key: z.string().min(1).max(128), copy_sha256: Sha256Hex });
export type Attestation = z.infer<typeof Attestation>;

export const Guardian = z.strictObject({
  name: z.string().trim().min(2).max(200),
  email: z.email().max(254),
});
export type Guardian = z.infer<typeof Guardian>;

export const CreateOrderRequest = z.strictObject({
  quote_id: z.uuid(),
  /** Locale of the attestation strings shown (defaults to the applicant's preferred language). */
  locale: Locale.optional(),
  attestations: z.array(Attestation).min(1).max(6),
  guardian: Guardian.optional(),
});
export type CreateOrderRequest = z.infer<typeof CreateOrderRequest>;

export const ParentLinkRequest = z.strictObject({
  quote_id: z.uuid(),
  /** Optional: the invite (`email.parent_pay_invite.*`) is sent to this address; it is never stored. */
  parent_email: z.email().max(254).optional(),
  locale: Locale.optional(),
});
export type ParentLinkRequest = z.infer<typeof ParentLinkRequest>;

/** 256-bit capability token (43 base64url chars), in the BODY only (never in a URL or a log). */
export const PayToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const PayResolveRequest = z.strictObject({ token: PayToken });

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
