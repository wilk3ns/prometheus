/**
 * U-2 account erasure, the pure part (ENG-T4 §4.4, `R-9`, `NEW-6`, `M-k`, `Counsel #4`): given the payment facts of an
 * applicant, may the account be erased now, and if not, why. Zero I/O; the same decision runs as the early D3a check and
 * again as the authoritative D3b check under the locks.
 */
export type ErasureBlockReason = 'SETTLEMENT_IN_FLIGHT' | 'MANUAL_REFUND_PENDING' | 'OPEN_PAYMENT_DISPUTE';

export interface ErasureFacts {
  /** An order is still `PENDING_PAYMENT` / `PENDING_PARENT`: a payment can still arrive. */
  readonly openOrder: boolean;
  /** Any obligation of the applicant's orders is `AWAITING_APPROVAL` / `PENDING` / `VENDOR_PENDING`, `RECORD_VAT_EVIDENCE` and receipts included. */
  readonly openObligation: boolean;
  /** A refund the machine could not make (`MANUAL_PAYOUT_REQUIRED`) is still owed to the payer. */
  readonly manualRefundPending: boolean;
  /** A refund waits for staff approval (FO-T6-1): someone is owed money, so the DSR clock runs, and deletion stays blocked as in flight. */
  readonly refundAwaitingApproval: boolean;
  /**
   * A card dispute is unresolved: `coalesce(dispute_status, 'needs_response') NOT IN ('won','lost','warning_closed')`
   * and the dispute is younger than 120 days (GDPR Art. 17(3)(e) / 12(4)).
   */
  readonly openDispute: boolean;
}

/** What the authoritative D3b step returned (the store reports it, the service maps it to the wire). */
export type ErasureOutcome =
  | { readonly kind: 'ERASED' }
  | { readonly kind: 'APPLICANT_GONE' }
  /** D1 never ran, or D-CLEAR withdrew it: nothing may be erased without the flag that stops new commerce. */
  | { readonly kind: 'NOT_REQUESTED' }
  /** Refused before any erasure statement ran. `facts` is the snapshot decided on; `orphanReservedHeadId` is set when
   *  the refusal is a credit still RESERVED while no open order or obligation explains it. */
  | {
      readonly kind: 'BLOCKED';
      readonly reason: ErasureBlockReason;
      readonly facts: ErasureFacts;
      readonly orphanReservedHeadId?: string;
    };

export const DISPUTE_HOLD_DAYS = 120;
/** Retry-After of a retryable block (seconds). */
export const SETTLEMENT_RETRY_AFTER_S = 900;
/** A refused deletion still owes the data subject an answer within one month (Art. 12(3)): escalate from day 20. */
export const DSR_ESCALATION_DAYS = 20;

/**
 * Precedence: the legal hold first (it names the lawful ground), then the owed refund (a person is waiting for money),
 * then plain in-flight settlement (self-healing, retry later).
 */
export function decideErasure(f: ErasureFacts): ErasureBlockReason | undefined {
  if (f.openDispute) return 'OPEN_PAYMENT_DISPUTE';
  if (f.manualRefundPending) return 'MANUAL_REFUND_PENDING';
  if (f.openOrder || f.openObligation) return 'SETTLEMENT_IN_FLIGHT';
  return undefined;
}
