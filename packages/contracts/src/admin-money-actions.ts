import { z } from 'zod';
import { StaffReason } from './admin-ops-actions.js';

/**
 * The payloads of the economics step-up actions (ENG-T6 section 6 M2/M6; architect RBAC-MATRIX 4.3 and 2c; M-C3 part 3): the manual refund, the sibling-card
 * override and the partner / ambassador promo. `z.strictObject` everywhere: the payload an admin signs is exactly what these accept, and an optional key is OMITTED,
 * never `null` (JCS hashes a null). The refund and the resolver actions that already exist (`REFUND_APPROVE`, `ORDER_PII_REDACT`, `OPS_MAIL_RESEND`,
 * `SETTLEMENT_RESOLVE`) keep their payloads in `admin-actions.ts`.
 */
const Uuid = z.uuid();

/**
 * The reasons a staff-created refund may name (a closed set, so the audit row and the SQL hash carry a code, never a sentence).
 * [ASSUMPTION] U-7: finance owns the list; this is the architect's interim set.
 */
export const MANUAL_REFUND_REASON_CODES = [
  'SERVICE_FAILURE',
  'DUPLICATE_PAYMENT',
  'POST_PAYMENT_INELIGIBILITY',
  'GOODWILL',
  'OTHER_SEE_TICKET',
] as const;
export type ManualRefundReasonCode = (typeof MANUAL_REFUND_REASON_CODES)[number];

/** EUR 10 000: above any order of the catalogue. What may actually be refunded is bounded by the order (the adapter), this bound only keeps a typo out of a signature. */
export const MANUAL_REFUND_MAX_CENTS = 1_000_000;

/**
 * `request_id` is chosen by the client: it becomes the id of the refund request (the SQL function recomputes this very payload, so the request must be
 * named before it is signed) and doubles as the idempotency key of the route.
 */
export const ManualRefundPayload = z.strictObject({
  request_id: Uuid,
  order_id: Uuid,
  amount_eur_cents: z.number().int().min(1).max(MANUAL_REFUND_MAX_CENTS),
  reason_code: z.enum(MANUAL_REFUND_REASON_CODES),
});

/** The reason of an override row is at least 20 characters (`ops.sibling_card_override.reason`). */
export const SiblingOverridePayload = z.strictObject({
  order_id: Uuid,
  reason: StaffReason.min(20),
});

export const PROMO_KINDS = ['IELTS_PARTNER', 'AMBASSADOR'] as const;
/** A promo code: upper-case letters and digits with single dashes, 4 to 32 characters; never the `PRM-` prefix of a peer referral code. */
export const PromoCodeShape = /^(?!PRM-)[A-Z0-9][A-Z0-9-]{2,30}[A-Z0-9]$/;
/** The partner bounty column's own ceiling (`promo_code_partner_bounty_cents_check`). */
export const PROMO_BOUNTY_MAX_CENTS = 3500;

/**
 * The discount is NOT a field: it is pinned to EUR 20 by the column CHECK (U-6 interim: OPS_MANAGER may mint because the discount cannot move; finance confirms the bounty).
 * `beneficiary_ref` is the partner or ambassador's id in the ops books, never a name.
 */
export const PromoMintPayload = z.strictObject({
  code: z.string().regex(PromoCodeShape),
  kind: z.enum(PROMO_KINDS),
  beneficiary_ref: z.string().regex(/^[a-z0-9][a-z0-9._-]{2,63}$/),
  partner_bounty_cents: z.number().int().min(1).max(PROMO_BOUNTY_MAX_CENTS).optional(),
  reason: StaffReason,
});

/** A discrepancy ticket is closed with a CODE, never a sentence: the note is shown to other staff and may reach a log (SEC-05.3). */
export const TicketNoteCode = z.string().regex(/^[A-Z][A-Z0-9_]{2,63}$/);
export const TicketClaimInput = z.strictObject({});
export const TicketCloseInput = z.strictObject({ note_code: TicketNoteCode });
