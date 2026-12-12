/**
 * Pure rules of the settlement obligation machine (ENG-T4 §4.1 item 1, §5). Zero I/O.
 *
 * An obligation is a durable, deduplicated promise ("this order must be settled / this payment refunded") written
 * atomically with the business state that created it. A worker claims it, acts, and settles it in the same
 * transaction as the resulting state change. `attempts` is the only fence: every vendor write re-reads it.
 */
export const OBLIGATION_KINDS = [
  'ORDER_PAID',
  'CLOSE_ORDER',
  'CANCEL_INTENT',
  'FULL_REFUND',
  'PARTIAL_REFUND',
  'DISPUTE',
  'SEND_RECEIPT',
  'RECORD_VAT_EVIDENCE',
] as const;
export type ObligationKind = (typeof OBLIGATION_KINDS)[number];

/**
 * `AWAITING_APPROVAL` (FO-T6-1): a refund obligation written atomically with the business state that owes it, but never claimed, never
 * timed and never counted as open until a staff approval releases it to `PENDING`. There is no path back and no other way out.
 */
export type ObligationStatus =
  'AWAITING_APPROVAL' | 'PENDING' | 'VENDOR_PENDING' | 'SUCCEEDED' | 'MANUAL_PAYOUT_REQUIRED';

export const REFUND_KINDS = ['FULL_REFUND', 'PARTIAL_REFUND'] as const;
export type RefundKind = (typeof REFUND_KINDS)[number];
export const isRefundKind = (k: ObligationKind): k is RefundKind =>
  k === 'FULL_REFUND' || k === 'PARTIAL_REFUND';

/** Claim order (lower first): money in and disputes before everything else. */
export const KIND_PRIORITY: Readonly<Record<ObligationKind, number>> = {
  ORDER_PAID: 1,
  DISPUTE: 2,
  RECORD_VAT_EVIDENCE: 3,
  SEND_RECEIPT: 3,
  CANCEL_INTENT: 4,
  CLOSE_ORDER: 5,
  FULL_REFUND: 6,
  PARTIAL_REFUND: 7,
};

/** Priorities 1..2 are the ones the reserved worker of each replica may claim (M-10). */
export const RESERVED_MAX_PRIORITY = 2;

/** The flat in-flight lease: covers up to 4 x 15 s of Stripe calls; a crash is recovered within it (R-13). */
export const LEASE_MS = 120_000;

const BACKOFF_MS = [5_000, 30_000, 120_000, 600_000, 3_600_000, 21_600_000] as const;
const SHORT_CAP_MS = 600_000;

/** Delay before the next attempt after the `failures`-th consecutive failure (1-based). */
export function backoffMs(kind: ObligationKind, failures: number): number {
  const ms = BACKOFF_MS[Math.min(Math.max(failures, 1), BACKOFF_MS.length) - 1] ?? BACKOFF_MS[5];
  return kind === 'SEND_RECEIPT' || kind === 'RECORD_VAT_EVIDENCE' ? Math.min(ms, SHORT_CAP_MS) : ms;
}

/** VENDOR_PENDING poll: hourly for the first 24 h of the obligation's life, then every 6 h. */
export function vendorPendingPollMs(ageMs: number): number {
  return ageMs < 24 * 3_600_000 ? 3_600_000 : 21_600_000;
}

/** A refund create is never sent once the first send is older than this (Stripe keeps idempotency keys 24 h). */
export const REFUND_FIRST_SEND_CUTOFF_MS = (22 * 60 + 55) * 60_000;

/** Days after the first vendor success when a refund is re-checked once (a late `failed` is still possible). */
export const REFUND_RECHECK_DAYS = 35;

export const PAID_LIKE_STATUSES = ['PAID', 'PARTIALLY_REFUNDED', 'REFUNDED', 'DISPUTED'] as const;
export const BETA_SEAT_CAP = 50;

/**
 * The `apps.due_timer` row that wakes the settlement driver for one obligation. ONE definition: `ObligationWriter.armIn` writes it and the
 * refund-approval testkit (`approvePendingRefunds`) builds its SQL from it, so the two can never drift (TC-21 L-5).
 */
export const DRIVE_TIMER = {
  kind: 'COMMERCE_DRIVE',
  payloadJson: '{}',
  dedupeKey: (obligationId: string): string => `drive:${obligationId}`,
} as const;
