import { canonicalJson, sha256Hex } from '@prometheus/kernel';

/**
 * Pure rules of the refund-approval gate (founder override FO-T6-1, TC-20 section 2, TC-21 B-4/B-5). Every cash or card refund is a
 * `commerce.refund_approval_request`; its obligations wait in `AWAITING_APPROVAL` and only a SECURITY DEFINER SQL function releases
 * them. The functions here mirror the database's rules to answer early and to build the hash the step-up challenge is bound to:
 * the SQL function stays the authority. Zero I/O.
 */
export const REFUND_CATEGORIES = [
  'SCENARIO_A_BUYER',
  'SCENARIO_A_AUTO_14D',
  'PAYMENT_INTEGRITY',
  'OPS_MANUAL',
] as const;
export type RefundCategory = (typeof REFUND_CATEGORIES)[number];

export const APPROVER_ROLES = ['SUPER_ADMIN', 'OPS_MANAGER', 'FINANCE_ANALYST'] as const;
export type ApproverRole = (typeof APPROVER_ROLES)[number];

/** Approve-only (no deny): an unanswered request is escalated mechanically, never closed (TC-21 B-7). */
/**
 * Finance U-7 (2026-12-13): a SYSTEM-created refund (anything but a staff `OPS_MANUAL` request) that waits for approval is paged at 40 hours, eight hours before the 48-hour promise
 * the buyer was given, so a human can still keep it. Once per request.
 */
export const SYSTEM_REFUND_SLA_WARN_MS = 40 * 3_600_000;
export const REFUND_OVERDUE_MS = 72 * 3_600_000;
export const REFUND_STALE_MS = 20 * 86_400_000;
/** Art. 12(3) GDPR: the one-month response period; the founder is paged at day 20 (TC-21 B-7). */
export const REFUND_ERASURE_FOUNDER_MS = 20 * 86_400_000;

export interface ApprovalFacts {
  readonly role: ApproverRole;
  /** `refund_cap_eur_cents` of the admin; NULL means 0 (fail-closed). */
  readonly capCents: bigint | null;
  /** The request amount; NULL for a PAYMENT_INTEGRITY request whose charge could not be bound. */
  readonly amountCents: bigint | null;
  /** B-4: a FULL_REFUND moves whatever Stripe holds on the intent, which the database cannot bind. */
  readonly hasFullRefundLeg: boolean;
}

/** Mirror of `commerce.approve_refund_request` (TC-21 B-4): SUPER_ADMIN always; the others only below their cap with no FULL_REFUND leg. */
export function canApprove(f: ApprovalFacts): boolean {
  if (f.role === 'SUPER_ADMIN') return true;
  return !f.hasFullRefundLeg && f.amountCents !== null && f.amountCents <= (f.capCents ?? 0n);
}

export const requestGroupKey = {
  item: (orderItemId: string): string => `item:${orderItemId}`,
  paymentIntent: (paymentIntentId: string): string => `pi:${paymentIntentId}`,
  ops: (requestId: string): string => `ops:${requestId}`,
} as const;

export interface RefundPayload {
  readonly requestId: string;
  readonly groupKey: string;
  readonly amountCents: bigint | null;
}

/** The JCS payload a step-up challenge of `REFUND_APPROVE` is bound to (TC-21 section 6 hash: keys sorted, ASCII values). */
export function refundApprovePayload(p: RefundPayload): string {
  return canonicalJson({
    amount_eur_cents: p.amountCents === null ? null : Number(p.amountCents),
    group_key: p.groupKey,
    request_id: p.requestId,
  });
}

/** Equals the hash `commerce.approve_refund_request` recomputes in SQL (proved by IT on three fixtures). */
export function refundApprovePayloadSha256(p: RefundPayload): string {
  return sha256Hex(refundApprovePayload(p));
}

/**
 * The amount a PAYMENT_INTEGRITY request is capped by: the charge the vendor reported, else the order's gross when the order owns the
 * intent, else unknown (NULL: SUPER_ADMIN only). Zero never becomes an amount (the column CHECK is `> 0`).
 */
export function paymentIntegrityAmount(input: {
  readonly factsAmountCents: bigint | undefined;
  readonly orderGrossCents: bigint | undefined;
  readonly orderOwnsIntent: boolean;
}): bigint | null {
  const raw = input.factsAmountCents ?? (input.orderOwnsIntent ? input.orderGrossCents : undefined);
  return raw !== undefined && raw > 0n ? raw : null;
}
