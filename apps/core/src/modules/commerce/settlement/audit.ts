import type { Database } from '@prometheus/db';
import { runTx } from '@prometheus/db';
import { sql } from 'kysely';
import { requestClose } from './close-requests.js';
import { DeletionAudit } from './deletion-audit.js';
import type { ObligationWriter } from '../infra/obligation-store.js';
import type { OrphanIntentSweep } from './orphan-intents.js';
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
 *  9. credit heads left RESERVED by a CANCELLED order, or a FAILED one whose refund succeeded, are released (`ReservationHealer`).
 *
 * Alert dedupe lives in process memory: after a restart, or on another replica, the same alert repeats once. That is
 * deliberate (a duplicate P0 is harmless, a lost one is not) and keeps the sweep free of alert-state writes.
 */
export interface AuditDeps {
  readonly db: Database;
  readonly writer: ObligationWriter;
  readonly log: (event: Record<string, unknown>) => void;
  readonly kick: (obligationIds: readonly string[]) => Promise<void>;
  /** A `CLAIM_IN_PROGRESS` older than this (from its CLAIM audit row) is a P0 `CLAIM_STALE`: the money is still owed. */
  readonly claimStaleAfterMs: number;
  readonly orphanIntents: Pick<OrphanIntentSweep, 'run'>;
  /** ENG-T5: deterministic heal of credit heads left RESERVED by a CANCELLED / refunded-FAILED order. */
  readonly healer: Pick<ReservationHealer, 'run'>;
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
  /** Obligation id -> UTC day of its last `CLAIM_STALE` alert. */
  private readonly staleAlertDay = new Map<string, string>();
  /** Highest severity already raised per obligation: an alert fires once per severity crossing, not once per sweep. */
  private readonly alerted = new Map<string, 'P1' | 'P0'>();

  private readonly deletions: DeletionAudit;

  constructor(private readonly d: AuditDeps) {
    this.deletions = new DeletionAudit(d.db, d.log);
  }

  async run(now: Date): Promise<AuditOutcome> {
    const { db, writer, log } = this.d;
    const kicks: string[] = [];
    const out = await runTx(db, 'DEFAULT', async (trx) => {
      const orphans = await sql<{ id: string }>`
        SELECT o.id FROM commerce.settlement_obligation o
         WHERE o.status IN ('PENDING','VENDOR_PENDING')
           AND NOT EXISTS (SELECT 1 FROM apps.due_timer t
                            WHERE t.dedupe_key = 'drive:' || o.id::text AND t.fired_at IS NULL AND t.cancelled_at IS NULL)`.execute(
        trx,
      );
      for (const o of orphans.rows) {
        await trx.deleteFrom('apps.due_timer').where('dedupe_key', '=', `drive:${o.id}`).execute();
        await writer.armIn(trx, o.id, 0);
        log({ event: 'OBLIGATION_ORPHANED', severity: 'P0', obligationId: o.id });
        kicks.push(o.id);
      }
      const rechecks = await sql<{ id: string }>`
        SELECT o.id FROM commerce.settlement_obligation o
          JOIN apps.due_timer t ON t.dedupe_key = 'drive:' || o.id::text
         WHERE o.kind IN ('FULL_REFUND','PARTIAL_REFUND') AND o.status = 'SUCCEEDED' AND o.ops_resolution IS NULL
           AND t.fired_at IS NULL AND t.cancelled_at IS NULL AND t.run_at <= ${now}`.execute(trx);
      let reopened = 0;
      for (const r of rechecks.rows) {
        if (await writer.reopenRefundIn(trx, r.id)) {
          reopened += 1;
          kicks.push(r.id);
        }
      }
      const stale = await trx
        .selectFrom('commerce.order')
        .select('id')
        .where('status', 'in', ['PENDING_PAYMENT', 'PENDING_PARENT'])
        .where('payment_window_expires_at', '<', new Date(now.getTime() - 5 * 60_000))
        .limit(200)
        .execute();
      let closes = 0;
      for (const o of stale) {
        const id = await requestClose(trx, writer, o.id, 'WINDOW_EXPIRED');
        if (id !== undefined) {
          closes += 1;
          kicks.push(id);
          log({ event: 'ORDER_WINDOW_OVERDUE', severity: 'P1', orderId: o.id });
        }
      }
      const aged = await sql<{ id: string; kind: string; age_s: number }>`
        SELECT o.id, o.kind, extract(epoch FROM (now() - o.created_at))::int AS age_s
          FROM commerce.settlement_obligation o
          LEFT JOIN apps.due_timer t ON t.dedupe_key = 'drive:' || o.id::text AND t.fired_at IS NULL AND t.cancelled_at IS NULL
         WHERE o.status IN ('PENDING','VENDOR_PENDING')
           AND (o.consecutive_failures > 0 OR t.run_at < now() - interval '2 minutes')
           AND o.created_at < now() - ${AGE_FLOOR_S} * interval '1 second'
         ORDER BY o.created_at
         LIMIT 100`.execute(trx);
      this.alertAged(aged.rows);
      // ENG-T5 H4: verify requests nobody served within a week are dead (the curator reads only the last 24 h)
      await sql`DELETE FROM apps.wiki_verify_request WHERE requested_at < now() - interval '7 days'`.execute(
        trx,
      );
      const purged = await sql`
        DELETE FROM commerce.quote q
         WHERE q.expires_at < now() - interval '1 hour'
           AND NOT EXISTS (SELECT 1 FROM commerce."order" o WHERE o.quote_id = q.id)`.execute(trx);
      return {
        orphansRepaired: orphans.rows.length,
        rechecksReopened: reopened,
        closesEnqueued: closes,
        quotesPurged: Number(purged.numAffectedRows ?? 0n),
      };
    });
    const deletion = await this.deletions.run(now);
    await this.alertManual(now);
    await this.alertStaleClaims(now);
    if (kicks.length > 0) await this.d.kick(kicks).catch(() => undefined);
    const orphans = await this.d.orphanIntents.run(now).catch(() => ({ ordersSwept: 0, cancelsEnqueued: 0 }));
    const healed = await this.d.healer.run().catch(() => ({ healed: 0, unexplained: 0 }));
    return {
      ...out,
      orphanIntentsCancelled: orphans.cancelsEnqueued,
      deletionFlagsCleared: deletion.flagsCleared,
      reservationsHealed: healed.healed,
    };
  }

  private alertAged(rows: ReadonlyArray<{ id: string; kind: string; age_s: number }>): void {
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
    const r = await this.d.db
      .selectFrom('commerce.settlement_obligation')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('status', '=', 'MANUAL_PAYOUT_REQUIRED')
      .where('ops_resolution', 'is', null)
      .executeTakeFirstOrThrow();
    if (Number(r.n) > 0) {
      this.lastManualAlertDay = day;
      this.d.log({ event: 'MANUAL_PAYOUT_BACKLOG', severity: 'P0', open: Number(r.n) });
    }
  }

  /** A claim (`CLAIM_IN_PROGRESS`) that outlives its TTL: P0 once per UTC day per obligation until settled or aborted. */
  private async alertStaleClaims(now: Date): Promise<void> {
    const day = now.toISOString().slice(0, 10);
    const cutoff = new Date(now.getTime() - this.d.claimStaleAfterMs);
    const stale = await sql<{ id: string; claimed_at: Date }>`
      SELECT o.id, coalesce(c.created_at, o.updated_at) AS claimed_at
        FROM commerce.settlement_obligation o
        LEFT JOIN LATERAL (SELECT a.created_at FROM commerce.settlement_resolution_audit a
                            WHERE a.obligation_id = o.id AND a.action = 'CLAIM'
                            ORDER BY a.created_at DESC LIMIT 1) c ON true
       WHERE o.ops_resolution = 'CLAIM_IN_PROGRESS'
         AND coalesce(c.created_at, o.updated_at) < ${cutoff}
       ORDER BY claimed_at
       LIMIT 100`.execute(this.d.db);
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
