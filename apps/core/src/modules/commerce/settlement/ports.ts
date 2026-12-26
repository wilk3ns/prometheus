import type { StripeWebhookEvent, PaymentFacts } from '@prometheus/infra-ports';
import type { RefusalCode, ObligationSnapshot, SettleArgs } from '../domain/resolution.js';

/**
 * Persistence ports of the settlement orchestration (ENG-T6 TECH_CONSULT-18 5, R-T6.0). The orchestrators in this folder decide
 * and sequence; every statement lives in a Kysely adapter under `../infra/settlement/`. Moving a statement behind a port changes
 * no SQL (the settlement SQL-trace snapshot proves it).
 */

// ---- U-2 deletion hygiene (D-CLEAR + the day-20 DSR clock) --------------------------------------------------------
export interface DeletionAuditStore {
  /** Withdraws every erasure flag requested before `olderThan`; returns how many were cleared. */
  clearStaleDeletionFlags(olderThan: Date): Promise<number>;
  /** Applicants whose first erasure request is older than `firstRequestedBefore` and still owed an answer (oldest first, at most 100). */
  dsrOverdue(
    now: Date,
    firstRequestedBefore: Date,
  ): Promise<ReadonlyArray<{ readonly id: string; readonly days: number }>>;
}

// ---- orphan credit-reservation heal -------------------------------------------------------------------------------
/** `AWAITING_APPROVAL`: the order's FULL_REFUND waits for staff approval (FO-T6-1): nothing to heal, nothing to page (the request has its own P0). */
export type HealOutcome = 'GONE' | 'HEALED' | 'UNEXPLAINED' | 'AWAITING_APPROVAL';
/** An order of the scan and its place in it (`createdAt` as the database writes it, to the microsecond). */
export interface OrphanedOrder {
  readonly orderId: string;
  readonly createdAt: string;
}
export interface ReservationHealStore {
  /** Orders that left a credit head RESERVED while being CANCELLED or FAILED: one page, the oldest first, starting after `after`. An empty page is the end of the scan. */
  orphanedOrders(after?: OrphanedOrder): Promise<readonly OrphanedOrder[]>;
  /** One commerce transaction under the H6 lock set: re-checks the order and heals it when one of the two safe cases holds. */
  healOrder(orderId: string, onOwnerMissing: (owners: number) => void): Promise<HealOutcome>;
}

// ---- orphan PaymentIntent sweep -----------------------------------------------------------------------------------
export interface OrphanCandidateQuery {
  readonly now: Date;
  readonly firstCutoff: Date;
  readonly confirmCutoff: Date;
  readonly minAgeMs: number;
  readonly confirmAfterMs: number;
  readonly batch: number;
  readonly lookbackDays: number;
}
export interface OrphanIntentStore {
  candidates(
    q: OrphanCandidateQuery,
  ): Promise<ReadonlyArray<{ readonly id: string; readonly pi: string | null }>>;
  /** Takes the per-order lease; the attempts so far, or `undefined` when another sweeper holds a live lease. */
  claim(orderId: string, now: Date, leaseUntil: Date): Promise<number | undefined>;
  backoff(orderId: string, attempts: number, nextTryAt: Date): Promise<void>;
  /** Records the examination (first pass, or the promotion to the confirming pass) and releases the lease. */
  recordExamined(args: {
    readonly orderId: string;
    readonly now: Date;
    readonly intentsFound: number;
    readonly intentsCancelled: number;
    readonly confirmAfterMs: number;
    readonly minAgeMs: number;
  }): Promise<void>;
  /** True for the one caller that records the (order, intent) page. */
  firstPage(orderId: string, intentId: string): Promise<boolean>;
}

// ---- settlementAudit ----------------------------------------------------------------------------------------------
export interface AgedObligation {
  readonly id: string;
  readonly kind: string;
  readonly age_s: number;
}
export interface RepairHooks {
  orphaned(obligationId: string): void;
  windowOverdue(orderId: string): void;
  /** Called inside the repair transaction, between the age scan and the purges (as before the extraction). */
  aged(rows: readonly AgedObligation[]): void;
}
export interface RepairOutcome {
  readonly orphansRepaired: number;
  readonly rechecksReopened: number;
  readonly closesEnqueued: number;
  readonly quotesPurged: number;
  readonly kicks: readonly string[];
}
export interface AuditStore {
  /** The one repair transaction of the sweep (orphaned drive timers, due refund re-checks, overdue windows, age scan, purges). */
  repair(now: Date, ageFloorSeconds: number, hooks: RepairHooks): Promise<RepairOutcome>;
  manualPayoutBacklog(): Promise<number>;
  /** The open (unpaid) orders of the seat-capped campaign in force and its cap; `undefined` without one. */
  openCampaignHolds(): Promise<
    { readonly campaignId: string; readonly open: number; readonly seatCap: number } | undefined
  >;
  staleClaims(
    claimedBefore: Date,
  ): Promise<ReadonlyArray<{ readonly id: string; readonly claimed_at: Date }>>;
}

// ---- ops:resolve-obligation ---------------------------------------------------------------------------------------
export type ResolutionAction = 'CLAIM' | 'ABORT_CLAIM' | 'SETTLE';
export type ResolutionOutcome =
  | {
      readonly ok: true;
      readonly action: ResolutionAction;
      readonly creditsReleased: boolean;
    }
  | { readonly ok: false; readonly refusal: RefusalCode | 'NOT_FOUND' | 'STALE_SNAPSHOT' };

export interface ResolutionSnapshot extends ObligationSnapshot {
  readonly orderApplicantId: string | null;
}
export interface ResolutionStore {
  /** The unlocked snapshot read (DEFAULT transaction, `ops_admin`). */
  snapshot(obligationId: string): Promise<ResolutionSnapshot | undefined>;
  /** The COMMERCE transaction as `ops_admin` (the role switch, L0, L1 helper, L2, L6, CAS on the snapshot, audit row, effects). */
  resolveAsOps(
    snap: ResolutionSnapshot,
    operator: string,
    action: ResolutionAction,
    args: SettleArgs | undefined,
  ): Promise<ResolutionOutcome>;
}

// ---- Stripe webhooks ----------------------------------------------------------------------------------------------
export interface WebhookResult {
  readonly received: true;
  readonly duplicate: boolean;
  readonly outcome: string;
}
export interface WebhookStore {
  /** Whether a dispute event's order can be resolved from the database alone (otherwise the vendor is asked first). */
  disputeOrderKnown(event: StripeWebhookEvent): Promise<boolean>;
  /** The one DEFAULT transaction: dedupe the event, dispatch it, enqueue / nudge the obligation it implies. */
  record(
    event: StripeWebhookEvent,
    prefetched: PaymentFacts | undefined,
  ): Promise<{ readonly result: WebhookResult; readonly kicks: readonly string[] }>;
}

// ---- refund approval escalation (TC-21 B-7) -----------------------------------------------------------------------
export interface WatchedRefundRequest {
  readonly id: string;
  readonly category: 'SCENARIO_A_BUYER' | 'SCENARIO_A_AUTO_14D' | 'PAYMENT_INTEGRITY' | 'OPS_MANUAL';
  readonly amountCents: number | null;
  /** Database clock: the request's age in whole seconds. */
  readonly ageS: number;
}

export interface BlockedErasure {
  readonly applicantId: string;
  readonly requestIds: readonly string[];
  /** GDPR Art. 12(3): `first_deletion_requested_at + 1 calendar month`, computed by the database (Jan 31 -> Feb 28/29). */
  readonly dsrDeadlineAt: Date;
  /** Database clock: whole seconds since `first_deletion_requested_at`. */
  readonly ageS: number;
}

export interface RefundWatchStore {
  /** Requests still `PENDING_APPROVAL`, oldest first. */
  pendingRequests(): Promise<readonly WatchedRefundRequest[]>;
  /** Applicants with a requested deletion and an `AWAITING_APPROVAL` leg: the SAME predicate as the erasure gate's `open_ob` for those rows. */
  blockedErasures(): Promise<readonly BlockedErasure[]>;
  /** Applicants holding an OPEN `refund-erasure*` ticket (the sweep closes the ones whose block cleared). */
  applicantsWithOpenErasureTickets(): Promise<readonly string[]>;
}

// ---- "being confirmed" PaymentIntent creates ---------------------------------------------------------------------
export interface IntentConfirmationRow {
  readonly orderId: string;
  /** Retries made so far (0 for a freshly claimed first retry). */
  readonly attempts: number;
  readonly firstUnknownAt: Date;
}
/** An open order whose PaymentIntent create ended UNKNOWN (`commerce.intent_confirmation`, migration 0031). Every instant is the caller's clock, never the database's. */
export interface IntentConfirmationStore {
  /** Idempotent: a second unknown outcome of the same order keeps the first row. */
  mark(orderId: string, now: Date, nextTryAt: Date): Promise<void>;
  /** Claims due rows in one statement (the lease is the new `next_try_at`), so two sweepers never take the same order. */
  claimDue(now: Date, leaseUntil: Date, batch: number): Promise<readonly IntentConfirmationRow[]>;
  backoff(orderId: string, attempts: number, nextTryAt: Date): Promise<void>;
  clear(orderId: string): Promise<void>;
}
