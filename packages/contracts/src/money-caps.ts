/**
 * The money caps of two finance rulings (COMM-ARCH-T7-RULINGS section 2, rows U-7 and U-6), as PURE functions. Each mirrors a statement of migration 0025 and
 * is proved against it by an integration test, so the two can never drift: a number lives here and in that SQL function, nowhere else.
 */

/** U-7: what one staff-created refund may name (EUR 1,000). Also the per-order cumulative ceiling, bounded again by what the card paid. */
export const MANUAL_REFUND_MAX_CENTS = 100_000;

/**
 * U-7 closed reason set of a staff-created refund: a code, never a sentence (it is hashed into the signed payload and stored on the leg). Finance owns the list.
 * Mirrored by `commerce.api_self_approve_manual_refund` and `commerce.guard_manual_refund_leg_reason`.
 */
export const MANUAL_REFUND_REASON_CODES = [
  'GOODWILL_DELAY',
  'DUPLICATE_CHARGE',
  'TECH_FAILURE_VOICE_OR_VAULT',
  'WIKI_ERROR_POST_PAY',
  'OPS_ESCALATION_APPROVED',
  'LEGAL_WITHDRAWAL',
] as const;
export type ManualRefundReasonCode = (typeof MANUAL_REFUND_REASON_CODES)[number];

/** U-7 self-approval ceilings by role (EUR 150 / EUR 500); any other role may not self-approve. Mirrors `commerce.manual_refund_self_approve_ceiling`. */
const SELF_APPROVE_CEILING_CENTS: Readonly<Record<string, number>> = {
  OPS_MANAGER: 15_000,
  SUPER_ADMIN: 50_000,
};

export function manualRefundSelfApproveCeilingCents(role: string): number {
  return Object.hasOwn(SELF_APPROVE_CEILING_CENTS, role) ? (SELF_APPROVE_CEILING_CENTS[role] ?? 0) : 0;
}

/**
 * The cap of a self-approval: LEAST(the admin's personal cap, the role ceiling). A SUPER_ADMIN without a personal cap is bounded by its ceiling alone; every
 * other role without one has no authority (0).
 */
export function selfApprovalCapCents(role: string, personalCapCents: number | null): number {
  const ceiling = manualRefundSelfApproveCeilingCents(role);
  return Math.min(personalCapCents ?? (role === 'SUPER_ADMIN' ? ceiling : 0), ceiling);
}

/** Who decides a staff-created manual refund (the self-approval cap is cumulative per order and creator, mirrored by `commerce.refund_approve_core`): itself (SELF), a second approver because of the amount (CAP_EXCEEDED) or because of the role (ROLE_REQUEST_ONLY). */
export type SelfApproval = 'SELF' | 'CAP_EXCEEDED' | 'ROLE_REQUEST_ONLY';

export function selfApproval(input: {
  readonly role: string;
  readonly holdsRefundApprove: boolean;
  readonly amountCents: number;
  readonly personalCapCents: number | null;
  /** What this creator already self-approved on the SAME order (its OPS_MANUAL requests approved by itself): the cap is a total, so splitting a refund never beats it. */
  readonly priorSelfApprovedCents: number;
}): SelfApproval {
  if (!input.holdsRefundApprove) return 'ROLE_REQUEST_ONLY';
  return input.priorSelfApprovedCents + input.amountCents <=
    selfApprovalCapCents(input.role, input.personalCapCents)
    ? 'SELF'
    : 'CAP_EXCEEDED';
}

/** U-7 per-order ceiling of ALL staff-created refunds together: min(what the card paid, EUR 1,000). Mirrors `commerce.guard_manual_refund_order_cap`. */
export function manualRefundOrderCapCents(paidCardCents: number): number {
  return Math.min(paidCardCents, MANUAL_REFUND_MAX_CENTS);
}

/** What one more staff-created refund of this order may still name (never negative). */
export function manualRefundRoomCents(paidCardCents: number, alreadyRequestedCents: number): number {
  return Math.max(0, manualRefundOrderCapCents(paidCardCents) - alreadyRequestedCents);
}

/** U-6: a partner bounty is paid in full only for an order of at least two items and EUR 115 of list price (CFO Guard 1); any other order pays at most EUR 15. */
export const PARTNER_PAYOUT_SINGLE_ITEM_MAX_CENTS = 1_500;
export const PARTNER_PAYOUT_MIN_ITEMS = 2;
export const PARTNER_PAYOUT_MIN_LIST_CENTS = 11_500;

export type PayoutTier = 'SINGLE_ITEM' | 'GUARD_1';

/** The tier an amount belongs to: at most EUR 15 vests on the single-item rule, anything above keeps CFO Guard 1 all-or-nothing. */
export function payoutTierOf(payoutCents: number): PayoutTier {
  return payoutCents <= PARTNER_PAYOUT_SINGLE_ITEM_MAX_CENTS ? 'SINGLE_ITEM' : 'GUARD_1';
}

/** U-6: payout = min(bounty, EUR 15) unless the order meets Guard 1. Mirrors `commerce.cac_payout_guard_tier`. */
export function partnerPayoutCents(input: {
  readonly bountyCents: number;
  readonly activeItems: number;
  readonly listSubtotalCents: number;
}): number {
  const meetsGuard1 =
    input.activeItems >= PARTNER_PAYOUT_MIN_ITEMS && input.listSubtotalCents >= PARTNER_PAYOUT_MIN_LIST_CENTS;
  return meetsGuard1 ? input.bountyCents : Math.min(input.bountyCents, PARTNER_PAYOUT_SINGLE_ITEM_MAX_CENTS);
}
