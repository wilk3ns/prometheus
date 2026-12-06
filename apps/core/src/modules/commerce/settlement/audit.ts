import type { Database } from '@prometheus/db';
import { runTx } from '@prometheus/db';
import { sql } from 'kysely';
import { requestClose } from './close-requests.js';
import type { ObligationWriter } from '../infra/obligation-store.js';

/**
 * `settlementAudit` (ENG-T4 §5, the commerce half of the 60 s WF-21 sweep). It repairs what a crash or a bug can leave
 * behind and raises the age alerts; every repair is idempotent and uses the same enqueue paths as the live code.
 *
 *  1. an open obligation without its unfired `COMMERCE_DRIVE` timer gets one back (P0 `OBLIGATION_ORPHANED`);
 *  2. a SUCCEEDED refund whose +35 d re-check is due is re-opened (the machine asks Stripe once more, M-a);
 *  3. an open order whose payment window ended more than 5 min ago gets its `CLOSE_ORDER` (P1);
 *  4. age alerts from `created_at` (failing, or its driver timer overdue by 2 min): P1 > 10 min / P0 > 1 h, receipts
 *     P1 > 60 s / P0 > 15 min, once per severity crossing; and `MANUAL_PAYOUT_REQUIRED` (daily);
 *  5. expired, unreferenced quotes are purged (F-4).
 */
export interface AuditDeps {
  readonly db: Database;
  readonly writer: ObligationWriter;
  readonly log: (event: Record<string, unknown>) => void;
  readonly kick: (obligationIds: readonly string[]) => Promise<void>;
}

export interface AuditOutcome {
  readonly orphansRepaired: number;
  readonly rechecksReopened: number;
  readonly closesEnqueued: number;
  readonly quotesPurged: number;
}

/** M-l: a receipt (VOS55) during a mailer outage is P1 after 60 s and P0 after 15 min; every other kind 10 min / 1 h. */
const AGE_LIMITS_S = {
  SEND_RECEIPT: { p1: 60, p0: 15 * 60 },
  OTHER: { p1: 10 * 60, p0: 60 * 60 },
} as const;
const AGE_FLOOR_S = AGE_LIMITS_S.SEND_RECEIPT.p1;

export class SettlementAudit {
  private lastManualAlertDay = '';
  /** Highest severity already raised per obligation: an alert fires once per severity crossing, not once per sweep. */
  private readonly alerted = new Map<string, 'P1' | 'P0'>();

  constructor(private readonly d: AuditDeps) {}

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
    await this.alertManual(now);
    if (kicks.length > 0) await this.d.kick(kicks).catch(() => undefined);
    return out;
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
}
