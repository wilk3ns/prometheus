import type { ManualRefundReasonCode } from '@prometheus/contracts';
import type { TxScope } from '@prometheus/db';

/**
 * The economics mutations of the admin plane (ENG-T6 section 6 M2/M6; architect RBAC-MATRIX 2c and 4.3), as ports the admin services call INSIDE the runner's
 * transaction (the step-up challenge is already consumed in it). They are implemented by the commerce module (`commerce/infra/admin`), which owns the lock
 * hierarchy (L0 -> L1 applicant -> L2 order), the obligation writer and the credit ledger; admin never imports commerce and never names a commerce table. A refusal
 * of the database that is a business answer is a VALUE; anything else throws and rolls the whole transaction (the consumed challenge with it) back.
 */

// ---- MANUAL_REFUND_REQUEST ---------------------------------------------------------------------------------------------------------------------------------
export type ManualRefundOpened =
  | { readonly kind: 'OPENED'; readonly legId: string }
  /** The same request id again: the request exists (a client retry); `sameShape` is false when it was made for another order or amount. */
  | { readonly kind: 'EXISTS'; readonly status: 'PENDING_APPROVAL' | 'APPROVED'; readonly sameShape: boolean }
  | { readonly kind: 'ORDER_NOT_FOUND' }
  | {
      readonly kind: 'NOT_REFUNDABLE';
      readonly reason:
        'ORDER_NOT_PAID' | 'NO_PAYMENT_INTENT' | 'AMOUNT_EXCEEDS_REFUNDABLE' | 'ORDER_MANUAL_CAP_EXCEEDED';
    };

export interface ManualRefundPort {
  /** L0 -> L1 -> L2, then the OPS_MANUAL request (`ops:<request_id>`) and its one `AWAITING_APPROVAL` PARTIAL_REFUND leg. No ticket yet. */
  open(
    tx: TxScope,
    input: {
      readonly requestId: string;
      readonly orderId: string;
      readonly amountCents: bigint;
      readonly reasonCode: ManualRefundReasonCode;
      /** The staff member opening the request: recorded as its creator (approver <> creator for a queued approval). */
      readonly createdByAdminId: string;
    },
  ): Promise<ManualRefundOpened>;
  /** `ops.admin_user.refund_cap_eur_cents` of the caller (`null` = no cap granted: zero). */
  refundCap(tx: TxScope, adminId: string): Promise<bigint | null>;
  /**
   * What `adminId` already self-approved on the order (its OPS_MANUAL requests approved by the creator itself): the self-approval cap is a total. Read inside the
   * transaction `open` took the order lock in, so a concurrent request of the same order is serialised behind it.
   */
  selfApprovedTotal(tx: TxScope, orderId: string, adminId: string): Promise<bigint>;
  /**
   * `commerce.api_self_approve_manual_refund` inside a SAVEPOINT, then arms the released legs. A refusal of the database (the role, the cap, the step-up) rolls the
   * savepoint back and answers `REFUSED`: the request then queues.
   */
  selfApprove(
    tx: TxScope,
    input: {
      readonly requestId: string;
      readonly adminId: string;
      readonly challengeSha256: string;
      readonly reasonCode: ManualRefundReasonCode;
    },
  ): Promise<{ readonly kind: 'APPROVED'; readonly released: number } | { readonly kind: 'REFUSED' }>;
  /** The P1 `REFUND_APPROVAL_PENDING` ticket of a request that waits for an approver. */
  raisePendingTicket(
    tx: TxScope,
    input: { readonly requestId: string; readonly amountCents: bigint },
  ): Promise<void>;
}

// ---- SIBLING_CARD_OVERRIDE ---------------------------------------------------------------------------------------------------------------------------------
export type SiblingHoldOutcome =
  | { readonly kind: 'RELEASED'; readonly heads: number }
  | { readonly kind: 'ORDER_NOT_FOUND' }
  /** The order has no reward held for sibling review (nothing to resolve, or already resolved). */
  | { readonly kind: 'NOT_HELD' }
  /** The third distinct passport on this card this season (`SIBLING_OVERRIDE_CAP_REACHED`). */
  | { readonly kind: 'CAP_REACHED' }
  /** This card, season and passport already carry an override. */
  | { readonly kind: 'ALREADY_OVERRIDDEN' };

export interface SiblingHoldPort {
  release(
    tx: TxScope,
    input: {
      readonly orderId: string;
      readonly adminId: string;
      readonly challengeSha256: string;
      readonly reason: string;
    },
  ): Promise<SiblingHoldOutcome>;
}

// ---- PROMO_MINT --------------------------------------------------------------------------------------------------------------------------------------------
export interface PromoMintPort {
  /** `commerce.api_mint_promo` (proves the step-up in the database). The discount is the column's pinned EUR 20 (U-6): this port has no argument for it. */
  mint(
    tx: TxScope,
    input: {
      readonly adminId: string;
      readonly challengeSha256: string;
      readonly code: string;
      readonly kind: 'IELTS_PARTNER' | 'AMBASSADOR';
      readonly beneficiaryRef: string;
      readonly partnerBountyCents: number | undefined;
      /** The signed reason: the database recomputes the step-up payload hash from these fields. */
      readonly reason: string;
    },
  ): Promise<{ readonly kind: 'MINTED' } | { readonly kind: 'CODE_TAKEN' }>;
}

// ---- ORDER_PII_REDACT, OPS_MAIL_RESEND ---------------------------------------------------------------------------------------------------------------------
export interface OrderPiiPort {
  /** `compliance.api_redact_order_pii` (proves the step-up in the database). */
  redact(
    tx: TxScope,
    input: {
      readonly orderId: string;
      readonly adminId: string;
      readonly challengeSha256: string;
      readonly reason: string;
    },
  ): Promise<{ readonly kind: 'REDACTED'; readonly rows: number } | { readonly kind: 'ORDER_NOT_FOUND' }>;
}

export interface MailResendPort {
  /** `commerce.api_enqueue_mail` (proves the step-up in the database), then arms the new obligation's drive timer. */
  enqueue(
    tx: TxScope,
    input: {
      readonly sourceObligationId: string;
      readonly template: 'manual' | 'failed-refund';
      readonly adminId: string;
      readonly challengeSha256: string;
    },
  ): Promise<
    | { readonly kind: 'ENQUEUED'; readonly obligationId: string; readonly inserted: boolean }
    | { readonly kind: 'SOURCE_NOT_FOUND' }
    /** The mail would not be true: the source is not a refund in the state the template tells of. */
    | { readonly kind: 'SOURCE_NOT_ELIGIBLE' }
  >;
}

// ---- SETTLEMENT_RESOLVE ------------------------------------------------------------------------------------------------------------------------------------
export interface SettlementResolveInput {
  readonly obligationId: string;
  readonly adminId: string;
  readonly challengeSha256: string;
  readonly action: 'CLAIM' | 'ABORT_CLAIM' | 'SETTLE';
  readonly resolution: string | null;
  readonly externalRef: string | null;
  readonly noteCode: string;
  readonly ticketRef: string | null;
  readonly payeeVerifiedSameAsPayer: boolean;
}

export type SettlementResolveOutcome =
  | {
      readonly kind: 'DONE';
      readonly action: 'CLAIM' | 'ABORT_CLAIM' | 'SETTLE';
      readonly creditsReleased: boolean;
    }
  | SettlementRefused;

export type SettlementRefused =
  | { readonly kind: 'NOT_FOUND' }
  /** A refusal of the resolution rules (`commerce/domain/resolution.ts`): a closed code, never a sentence. */
  | { readonly kind: 'REFUSED'; readonly refusal: string; readonly stale: boolean };

/** The vendor's word on the obligation's PaymentIntent, read BEFORE the transaction (M-5); `paymentIntentId` is the intent the facts were read for. */
export interface SettlementVendorFacts {
  readonly paymentIntentId: string | null;
  /** The rules read the Stripe `status` of each dispute and refund and nothing else. */
  readonly disputes: ReadonlyArray<{ readonly status: string }>;
  readonly refunds: ReadonlyArray<{ readonly status: string }>;
}

export type SettlementGatherOutcome =
  | { readonly kind: 'FACTS'; readonly facts: SettlementVendorFacts }
  /** No read-only vendor key in this process (the `ops_admin` CLI stays the path), or the vendor did not answer in time: the route answers 503, a closed code. */
  | { readonly kind: 'UNAVAILABLE' };

export interface SettlementResolvePort {
  /**
   * Phase 1, OUTSIDE any transaction (reviewer M-5): the vendor facts of the rules. A CLAIM or a SETTLE needs them; an ABORT_CLAIM does not (no vendor call, never unavailable).
   * The facts are a hint: `resolve` compares the PaymentIntent they were read for with the snapshot it takes under its own transaction and refuses a mismatch as stale.
   */
  gatherVendorFacts(input: {
    readonly obligationId: string;
    readonly action: 'CLAIM' | 'ABORT_CLAIM' | 'SETTLE';
  }): Promise<SettlementGatherOutcome>;
  /**
   * Phase 2, the audited resolution of one obligation INSIDE the admin transaction: the unlocked snapshot, the rules over the gathered facts, then L0 -> L1 -> L2 -> the
   * compare-and-swap on the snapshot -> `commerce.api_resolve_obligation` (the step-up proof and the audit row) -> credit release and mail.
   */
  resolve(
    tx: TxScope,
    input: SettlementResolveInput,
    facts: SettlementVendorFacts,
  ): Promise<SettlementResolveOutcome>;
  /** "The cause is fixed, try again now" (ENG-T8 P13): the audited retry of an open obligation in backoff, INSIDE the admin transaction. Changes its schedule and nothing else. */
  retryNow(
    tx: TxScope,
    input: {
      readonly obligationId: string;
      readonly adminId: string;
      readonly challengeSha256: string;
      readonly ticketRef: string;
    },
  ): Promise<{ readonly kind: 'DONE' } | SettlementRefused>;
}

/** Everything the economics mutations need from the commerce module, as the composition hands it over in one piece. */
export interface MoneyOpsPorts {
  readonly manualRefunds: ManualRefundPort;
  readonly siblingHolds: SiblingHoldPort;
  readonly promos: PromoMintPort;
  readonly orders: OrderPiiPort;
  readonly mail: MailResendPort;
  readonly settlements: SettlementResolvePort;
}
