import { z } from 'zod';

/**
 * The back-office price management shapes (ADR-S-T7-23): the step-up payloads, the proposal / validation inputs and the reason codes. `z.strictObject` everywhere: the payload an
 * admin signs is exactly what these accept. The SQL (`commerce.price_set_payload_sha`, `price_set_id_payload_sha`) recomputes the JCS of the two step-up payloads from the stored row,
 * so a signature moves one price set and nothing else.
 */
const Uuid = z.uuid();
const Cents = z.number().int().min(1).max(100_000_000);

/** The instant a price list takes effect: an ISO-8601 UTC instant with milliseconds (what `Date.prototype.toISOString` prints and the SQL hash reproduces). */
export const PriceInstant = z.iso.datetime({ offset: false, precision: 3 });

/** A closed set: a reason is a code, never a sentence (it reaches the audit row and may reach a log). */
export const PRICE_REASON_CODES = [
  'COST_PASS_THROUGH',
  'MARKET_ADJUSTMENT',
  'PROMOTION_END',
  'FX_ADJUSTMENT',
  'CORRECTION',
] as const;
export const PriceReasonCode = z.enum(PRICE_REASON_CODES);
export type PriceReasonCode = z.infer<typeof PriceReasonCode>;

export const PRICING_CATALOGS = ['BETA_PRE_VAT', 'OPTION_C_VAT_INCLUSIVE'] as const;

/** What is shown and signed when a proposal is approved: the prices and the instant, bound to the set's id. */
export const PriceSetApprovePayload = z.strictObject({
  id: Uuid,
  t1_eur_cents: Cents,
  t2_eur_cents: Cents,
  t3_eur_cents: Cents,
  effective_from: PriceInstant,
});

export const PriceSetCancelPayload = z.strictObject({ id: Uuid });

/** `POST /pricing/validate`: nothing is stored. */
export const PriceSetValidateInput = z.strictObject({
  catalog: z.enum(PRICING_CATALOGS),
  t1_eur_cents: Cents,
  t2_eur_cents: Cents,
  t3_eur_cents: Cents,
  effective_from: PriceInstant,
});

/** `POST /pricing/proposals`: `id` is chosen by the client (the idempotency key of the proposal and the id the approver later signs). */
export const PriceSetProposalInput = PriceSetValidateInput.extend({
  id: Uuid,
  reason_code: PriceReasonCode,
});
export type PriceSetProposalInput = z.infer<typeof PriceSetProposalInput>;
export type PriceSetValidateInput = z.infer<typeof PriceSetValidateInput>;

/** Withdraw and reject carry no body. */
export const PriceSetNoBody = z.strictObject({});
