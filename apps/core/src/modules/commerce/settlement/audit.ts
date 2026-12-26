import { holdPressureHigh } from '../domain/campaign-hold.js';
import type { ObligationWriter } from '../infra/obligation-store.js';
import { DeletionAudit } from './deletion-audit.js';
import type { IntentConfirmationSweep } from './intent-confirmation.js';
import type { OrphanIntentSweep } from './orphan-intents.js';
import type { AgedObligation, AuditStore, DeletionAuditStore } from './ports.js';
import type { RefundApprovalWatch } from './refund-watch.js';
import type { ReservationHealer } from './reservation-healer.js';

/**
 * `settlementAudit` (ENG-T4 §5, the commerce half of the 60 s WF-21 sweep). It repairs what a crash or a bug can leave
 * behind and raises the age alerts; every repair is idempotent and uses the same enqueue paths as the live code.
 *
 *  1. an open obligation without its unfired `COMMERCE_DRIVE` timer gets one back (P0 `OBLIGATION_ORPHANED`);
 *  2. a SUCCEEDED refund whose +35 d re-check is due is re-opened (the machine asks Stripe once more, M-a);
 *  3. an open order whose payment window ended more than 5 min ago gets its `CLOSE_ORDER` (P1);
 *  4. age alerts from `created_at` (failing, or its driver timer overdue by 2 min): P1 > 10 min / P0 > 1 h, receipts
 *     P1 > 60 s / P0 > 15 min, once per severity crossing; and `MANUAL_PAYOUT_REQUIRED` (daily);
 *  5. expired, unreferenced quotes are purged (F-4);
 *  6. settled orders are examined once for PaymentIntents nobody attached (`OrphanIntentSweep`, vendor I/O outside any
 *     transaction): each payable one gets a durable `CANCEL_INTENT`;
 *  7. U-2 hygiene (`DeletionAudit`): `D-CLEAR` of stale erasure flags and the day-20 DSR P0 (the paused erasure itself is
 *     executed by `ProfileService.autoErasePending`, U-T4-1);
 *  8. a manual payout claimed by an operator and neither settled nor aborted within `claimStaleAfterMs` raises P0
 *     `CLAIM_STALE` (a claimed obligation leaves the backlog count, so without this the money owed could go silent);
 * 10. `apps.wiki_verify_request` rows older than 7 days are pruned (ENG-T5 H4: the inbox of the wiki-curator);
 * 11. the refund-approval escalation ladder (`RefundApprovalWatch`, TC-21 B-7): 72 h and 20 d requests, awaiting legs that block an erasure.
 * 12. campaign hold signals older than 7 days are purged, and open unpaid holds above a quarter of the seat cap raise P2
 *     `CAMPAIGN_HOLD_PRESSURE` (daily; founder default D-1: an alert only, nothing is blocked);
 *  9. credit heads left RESERVED by a CANCELLED order, or a FAILED one whose refund succeeded, are released (`ReservationHealer`).
 *
 * Alert dedupe lives in process memory: after a restart, or on another replica, the same alert repeats once. That is
 * deliberate (a duplicate P0 is harmless, a lost one is not) and keeps the sweep free of alert-state writes.
 */
export interface AuditDeps {
  readonly writer: ObligationWriter;
  readonly log: (event: Record<string, unknown>) => void;
  readonly kick: (obligationIds: readonly string[]) => Promise<void>;
  /** A `CLAIM_IN_PROGRESS` older than this (from its CLAIM audit row) is a P0 `CLAIM_STALE`: the money is still owed. */
  readonly claimStaleAfterMs: number;
  /** Founder directive 2026-12-17: orders whose PaymentIntent create ended unknown are retried under the same key. */
  readonly intentConfirmation: Pick<IntentConfirmationSweep, 'run'>;
  readonly orphanIntents: Pick<OrphanIntentSweep, 'run'>;
  /** FO-T6-1: the escalation ladder of unapproved refunds (it escalates, it never approves). */
  readonly refundWatch: Pick<RefundApprovalWatch, 'run'>;
  /** ENG-T5: deterministic heal of credit heads left RESERVED by a CANCELLED / refunded-FAILED order. */
  readonly healer: Pick<ReservationHealer, 'run'>;
  /** Persistence, built by the composition root (the orchestrator never imports its Kysely adapter). */
  readonly store: AuditStore;
  readonly deletionStore: DeletionAuditStore;
}

export interface AuditOutcome {
  readonly orphansRepaired: number;
  readonly rechecksReopened: number;
  readonly closesEnqueued: number;
  readonly quotesPurged: number;
  readonly orphanIntentsCancelled: number;
  readonly deletionFlagsCleared: number;
  readonly reservationsHealed: number;
}

/** M-l: a receipt (VOS55) during a mailer outage is P1 after 60 s and P0 after 15 min; every other kind 10 min / 1 h. */
const AGE_LIMITS_S = {
  SEND_RECEIPT: { p1: 60, p0: 15 * 60 },
  OTHER: { p1: 10 * 60, p0: 60 * 60 },
} as const;
const AGE_FLOOR_S = AGE_LIMITS_S.SEND_RECEIPT.p1;

export class SettlementAudit {
  private lastManualAlertDay = '';
  private lastHoldPressureDay = '';
  /** Obligation id -> UTC day of its last `CLAIM_STALE` alert. */
  private readonly staleAlertDay = new Map<string, string>();
  /** Highest severity already raised per obligation: an alert fires once per severity crossing, not once per sweep. */
  private readonly alerted = new Map<string, 'P1' | 'P0'>();

  private readonly deletions: DeletionAudit;
  private readonly store: AuditStore;

  constructor(private readonly d: AuditDeps) {
    this.deletions = new DeletionAudit(d.deletionStore, d.log);
    this.store = d.store;
  }

  async run(now: Date): Promise<AuditOutcome> {
    const { log } = this.d;
    const repaired = await this.store.repair(now, AGE_FLOOR_S, {
      orphaned: (obligationId) => log({ event: 'OBLIGATION_ORPHANED', severity: 'P0', obligationId }),
      windowOverdue: (orderId) => log({ event: 'ORDER_WINDOW_OVERDUE', severity: 'P1', orderId }),
      aged: (rows) => this.alertAged(rows),
    });
    const { kicks, ...out } = repaired;
    const deletion = await this.deletions.run(now);
    await this.alertManual(now);
    await this.alertHoldPressure(now);
    await this.alertStaleClaims(now);
    if (kicks.length > 0) await this.d.kick(kicks).catch(() => undefined);
    await this.d.intentConfirmation.run(now).catch((e: unknown) => {
      this.d.log({
        event: 'INTENT_CONFIRMATION_SWEEP_FAILED',
        severity: 'P1',
        error: e instanceof Error ? e.name : 'unknown',
      });
    });
    const orphans = await this.d.orphanIntents.run(now).catch(() => ({ ordersSwept: 0, cancelsEnqueued: 0 }));
    const healed = await this.d.healer.run().catch(() => ({ healed: 0, unexplained: 0 }));
    await this.d.refundWatch.run().catch((e: unknown) => {
      // a failing escalation sweep must never stop the repairs above; it is itself reported, by error class only
      this.d.log({
        event: 'REFUND_WATCH_FAILED',
        severity: 'P1',
        error: e instanceof Error ? e.name : 'unknown',
      });
    });
    return {
      ...out,
      orphanIntentsCancelled: orphans.cancelsEnqueued,
      deletionFlagsCleared: deletion.flagsCleared,
      reservationsHealed: healed.healed,
    };
  }

  private alertAged(rows: readonly AgedObligation[]): void {
    const live = new Set(rows.map((r) => r.id));
    for (const id of this.alerted.keys()) if (!live.has(id)) this.alerted.delete(id);
    for (const a of rows) {
      const limits = a.kind === 'SEND_RECEIPT' ? AGE_LIMITS_S.SEND_RECEIPT : AGE_LIMITS_S.OTHER;
      const severity = a.age_s > limits.p0 ? 'P0' : a.age_s > limits.p1 ? 'P1' : undefined;
      if (severity === undefined) continue;
      const seen = this.alerted.get(a.id);
      if (seen === 'P0' || seen === severity) continue;
      this.alerted.set(a.id, severity);
      this.d.log({
        event: 'OBLIGATION_AGED',
        severity,
        obligationId: a.id,
        kind: a.kind,
        ageSeconds: a.age_s,
      });
    }
  }

  /** `MANUAL_PAYOUT_REQUIRED` is money owed to a person: one P0 summary per UTC day while any is open. */
  private async alertManual(now: Date): Promise<void> {
    const day = now.toISOString().slice(0, 10);
    if (day === this.lastManualAlertDay) return;
    const open = await this.store.manualPayoutBacklog();
    if (open > 0) {
      this.lastManualAlertDay = day;
      this.d.log({ event: 'MANUAL_PAYOUT_BACKLOG', severity: 'P0', open });
    }
  }

  private async alertHoldPressure(now: Date): Promise<void> {
    const day = now.toISOString().slice(0, 10);
    if (day === this.lastHoldPressureDay) return;
    const holds = await this.store.openCampaignHolds();
    if (holds === undefined || !holdPressureHigh(holds.open, holds.seatCap)) return;
    this.lastHoldPressureDay = day;
    this.d.log({
      event: 'CAMPAIGN_HOLD_PRESSURE',
      severity: 'P2',
      campaignId: holds.campaignId,
      openHolds: holds.open,
      seatCap: holds.seatCap,
    });
  }

  /** A claim (`CLAIM_IN_PROGRESS`) that outlives its TTL: P0 once per UTC day per obligation until settled or aborted. */
  private async alertStaleClaims(now: Date): Promise<void> {
    const day = now.toISOString().slice(0, 10);
    const cutoff = new Date(now.getTime() - this.d.claimStaleAfterMs);
    const stale = { rows: await this.store.staleClaims(cutoff) };
    const live = new Set(stale.rows.map((r) => r.id));
    for (const id of this.staleAlertDay.keys()) if (!live.has(id)) this.staleAlertDay.delete(id);
    for (const r of stale.rows) {
      if (this.staleAlertDay.get(r.id) === day) continue;
      this.staleAlertDay.set(r.id, day);
      this.d.log({
        event: 'CLAIM_STALE',
        severity: 'P0',
        obligationId: r.id,
        claimedAt: r.claimed_at.toISOString(),
        ttlHours: this.d.claimStaleAfterMs / 3_600_000,
      });
    }
  }
}
