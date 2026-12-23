import { runTx, type Database } from '@prometheus/db';
import { sql } from 'kysely';
import { requestClose } from '../../settlement/close-requests.js';
import type { AgedObligation, AuditStore, RepairHooks, RepairOutcome } from '../../settlement/ports.js';
import { openHoldCountIn, purgeHoldSignalsIn } from '../campaign-holds.js';
import type { ObligationWriter } from '../obligation-store.js';

/** `AuditStore`: the repair transaction and the two alert scans of the 60 s `settlementAudit` sweep. */
export class KyselyAuditStore implements AuditStore {
  constructor(
    private readonly db: Database,
    private readonly writer: ObligationWriter,
  ) {}

  async repair(now: Date, ageFloorSeconds: number, hooks: RepairHooks): Promise<RepairOutcome> {
    const { writer } = this;
    const kicks: string[] = [];
    const main = await runTx(this.db, 'DEFAULT', async (trx) => {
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
        hooks.orphaned(o.id);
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
      const aged = await sql<AgedObligation>`
        SELECT o.id, o.kind, extract(epoch FROM (now() - o.created_at))::int AS age_s
          FROM commerce.settlement_obligation o
          LEFT JOIN apps.due_timer t ON t.dedupe_key = 'drive:' || o.id::text AND t.fired_at IS NULL AND t.cancelled_at IS NULL
         WHERE o.status IN ('PENDING','VENDOR_PENDING')
           AND (o.consecutive_failures > 0 OR t.run_at < now() - interval '2 minutes')
           AND o.created_at < now() - ${ageFloorSeconds} * interval '1 second'
         ORDER BY o.created_at
         LIMIT 100`.execute(trx);
      hooks.aged(aged.rows);
      // ENG-T5 H4: verify requests nobody served within a week are dead (the curator reads only the last 24 h)
      await sql`DELETE FROM apps.wiki_verify_request WHERE requested_at < now() - interval '7 days'`.execute(
        trx,
      );
      const purged = await sql`
        DELETE FROM commerce.quote q
         WHERE q.expires_at < now() - interval '1 hour'
           AND NOT EXISTS (SELECT 1 FROM commerce."order" o WHERE o.quote_id = q.id)`.execute(trx);
      await purgeHoldSignalsIn(trx, now);
      return {
        orphansRepaired: orphans.rows.length,
        rechecksReopened: reopened,
        quotesPurged: Number(purged.numAffectedRows ?? 0n),
      };
    });
    const closesEnqueued = await this.closeOverdue(now, hooks, kicks);
    return { ...main, closesEnqueued, kicks };
  }

  /** Each overdue order in a transaction of its own: `requestClose` locks it (L2), and no transaction may collect many order locks behind obligation rows. */
  private async closeOverdue(now: Date, hooks: RepairHooks, kicks: string[]): Promise<number> {
    const stale = await this.db
      .selectFrom('commerce.order')
      .select('id')
      .where('status', 'in', ['PENDING_PAYMENT', 'PENDING_PARENT'])
      .where('payment_window_expires_at', '<', new Date(now.getTime() - 5 * 60_000))
      .orderBy('id')
      .limit(200)
      .execute();
    let closes = 0;
    for (const o of stale) {
      const id = await runTx(this.db, 'DEFAULT', (trx) =>
        requestClose(trx, this.writer, o.id, 'WINDOW_EXPIRED'),
      );
      if (id === undefined) continue;
      closes += 1;
      kicks.push(id);
      hooks.windowOverdue(o.id);
    }
    return closes;
  }

  openCampaignHolds() {
    return openHoldCountIn(this.db);
  }

  async manualPayoutBacklog(): Promise<number> {
    const r = await this.db
      .selectFrom('commerce.settlement_obligation')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('status', '=', 'MANUAL_PAYOUT_REQUIRED')
      .where('ops_resolution', 'is', null)
      .executeTakeFirstOrThrow();
    return Number(r.n);
  }

  async staleClaims(
    claimedBefore: Date,
  ): Promise<ReadonlyArray<{ readonly id: string; readonly claimed_at: Date }>> {
    const stale = await sql<{ id: string; claimed_at: Date }>`
      SELECT o.id, coalesce(c.created_at, o.updated_at) AS claimed_at
        FROM commerce.settlement_obligation o
        LEFT JOIN LATERAL (SELECT a.created_at FROM commerce.settlement_resolution_audit a
                            WHERE a.obligation_id = o.id AND a.action = 'CLAIM'
                            ORDER BY a.created_at DESC LIMIT 1) c ON true
       WHERE o.ops_resolution = 'CLAIM_IN_PROGRESS'
         AND coalesce(c.created_at, o.updated_at) < ${claimedBefore}
       ORDER BY claimed_at
       LIMIT 100`.execute(this.db);
    return stale.rows;
  }
}
