import { REFUND_KINDS } from './obligations.js';

/**
 * What the buyer sees of an item's refund (TC-20 2.9, MA3A-C1 ruling 5): a single word derived from the item's refund obligations (the
 * refund kinds only). It answers "where is my money", never "who approves": the approval queue is staff-side.
 */
export const REFUND_STATES = [
  'NONE',
  'AWAITING_APPROVAL',
  'IN_PROGRESS',
  'REFUNDED',
  'ACTION_NEEDED',
] as const;
export type RefundState = (typeof REFUND_STATES)[number];

export interface RefundLegFacts {
  readonly kind: string;
  readonly status: string;
  readonly opsResolution: string | null;
}

/**
 * In order, the first rule that holds:
 *  1. no refund leg                                   -> NONE
 *  2. any leg AWAITING_APPROVAL                       -> AWAITING_APPROVAL
 *  3. any MANUAL_PAYOUT_REQUIRED leg that ops has not settled (resolution NULL or CLAIM_IN_PROGRESS) -> ACTION_NEEDED
 *  4. any PENDING / VENDOR_PENDING leg                -> IN_PROGRESS
 *  5. otherwise (every leg SUCCEEDED or settled by ops) -> REFUNDED
 * Non-refund obligations (receipts, closes, disputes) are ignored.
 */
export function refundStateOf(legs: readonly RefundLegFacts[]): RefundState {
  const refunds = legs.filter((l) => (REFUND_KINDS as readonly string[]).includes(l.kind));
  if (refunds.length === 0) return 'NONE';
  if (refunds.some((l) => l.status === 'AWAITING_APPROVAL')) return 'AWAITING_APPROVAL';
  if (
    refunds.some(
      (l) =>
        l.status === 'MANUAL_PAYOUT_REQUIRED' &&
        (l.opsResolution === null || l.opsResolution === 'CLAIM_IN_PROGRESS'),
    )
  )
    return 'ACTION_NEEDED';
  if (refunds.some((l) => l.status === 'PENDING' || l.status === 'VENDOR_PENDING')) return 'IN_PROGRESS';
  return 'REFUNDED';
}
