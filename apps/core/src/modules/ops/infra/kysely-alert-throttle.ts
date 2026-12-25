import { runTx, type Database } from '@prometheus/db';
import { sql } from 'kysely';
import { pagesUncounted, type AlertThrottle, type ThrottleSubject } from '../app/alert-throttle.js';
import {
  APPLICANT_WINDOW_HOURS,
  GLOBAL_WINDOW_MINUTES,
  renderThrottleDigest,
  throttleVerdict,
  type ThrottleVerdict,
} from '../domain/alert-throttle.js';
import { recordPageIn, stampTicket } from './page-record.js';

/**
 * The two budgets of a ticket (0045). The ops-api login chooses how many tickets it raises and about whom, so they count in a global bucket of their own and in no applicant's: otherwise they would hold
 * back the pages of the core, some of which are about that login.
 */
function budgetsOf(ticket: ThrottleSubject): {
  readonly global: '*' | 'ops';
  readonly applicant: string | null;
} {
  return ticket.raisedByOps
    ? { global: 'ops', applicant: null }
    : { global: '*', applicant: ticket.applicantId ?? null };
}

/**
 * `ops.alert_throttle_bucket` (app_core: SELECT, INSERT, UPDATE, DELETE) and the page record of 0046. Lock order is always the global bucket, then the
 * applicant bucket, so two dispatchers on two replicas serialise on the global row and neither can overshoot the limit.
 */
export class KyselyAlertThrottle implements AlertThrottle {
  constructor(private readonly db: Database) {}

  async decide(ticket: ThrottleSubject): Promise<ThrottleVerdict> {
    if (pagesUncounted(ticket)) return 'SEND';
    const budget = budgetsOf(ticket);
    const verdict = await runTx(this.db, 'DEFAULT', async (trx) => {
      await sql`INSERT INTO ops.alert_throttle_bucket (scope, scope_key, window_start)
        VALUES ('GLOBAL_NON_P0', ${budget.global}, date_bin(${`${GLOBAL_WINDOW_MINUTES} minutes`}::interval, now(), '2000-01-01'::timestamptz))
        ON CONFLICT DO NOTHING`.execute(trx);
      const global = (
        await sql<{
          sent_count: number;
          window_start: Date;
        }>`SELECT sent_count, window_start FROM ops.alert_throttle_bucket
          WHERE scope = 'GLOBAL_NON_P0' AND scope_key = ${budget.global}
            AND window_start = date_bin(${`${GLOBAL_WINDOW_MINUTES} minutes`}::interval, now(), '2000-01-01'::timestamptz)
          FOR UPDATE`.execute(trx)
      ).rows[0];
      if (global === undefined) throw new Error('the global alert bucket vanished under its lock');
      const applicantPagedRecently =
        budget.applicant === null
          ? false
          : (
              await sql`SELECT 1 FROM ops.alert_throttle_bucket
                WHERE scope = 'APPLICANT' AND scope_key = ${budget.applicant}
                  AND window_start > now() - ${`${APPLICANT_WINDOW_HOURS} hours`}::interval AND sent_count > 0
                FOR UPDATE`.execute(trx)
            ).rows.length > 0;
      const verdict = throttleVerdict({
        priority: ticket.priority,
        applicantPagedRecently,
        globalSent: global.sent_count,
      });
      if (verdict === 'SEND') {
        await sql`UPDATE ops.alert_throttle_bucket SET sent_count = sent_count + 1
          WHERE scope = 'GLOBAL_NON_P0' AND scope_key = ${budget.global} AND window_start = ${global.window_start}`.execute(
          trx,
        );
        if (budget.applicant !== null) {
          await sql`INSERT INTO ops.alert_throttle_bucket (scope, scope_key, window_start, sent_count)
            VALUES ('APPLICANT', ${budget.applicant}, now(), 1) ON CONFLICT DO NOTHING`.execute(trx);
        }
      } else {
        await sql`UPDATE ops.alert_throttle_bucket SET suppressed_count = suppressed_count + 1,
            digest_due_at = coalesce(digest_due_at, window_start + ${`${GLOBAL_WINDOW_MINUTES} minutes`}::interval)
          WHERE scope = 'GLOBAL_NON_P0' AND scope_key = ${budget.global} AND window_start = ${global.window_start}`.execute(
          trx,
        );
        await recordPageIn(trx, ticket.id);
      }
      return verdict;
    });
    // after the commit: the ops-api may hold the ticket, and nobody waits for that under the lock of the bucket
    if (verdict === 'SUPPRESS') await stampTicket(this.db, ticket.id);
    return verdict;
  }

  async giveBack(ticket: ThrottleSubject): Promise<void> {
    if (pagesUncounted(ticket)) return;
    const budget = budgetsOf(ticket);
    await runTx(this.db, 'DEFAULT', async (trx) => {
      await sql`UPDATE ops.alert_throttle_bucket SET sent_count = greatest(sent_count - 1, 0)
        WHERE scope = 'GLOBAL_NON_P0' AND scope_key = ${budget.global}
          AND window_start = date_bin(${`${GLOBAL_WINDOW_MINUTES} minutes`}::interval, now(), '2000-01-01'::timestamptz)`.execute(
        trx,
      );
      if (budget.applicant !== null) {
        await sql`DELETE FROM ops.alert_throttle_bucket WHERE scope = 'APPLICANT' AND scope_key = ${budget.applicant}
          AND window_start = (SELECT max(window_start) FROM ops.alert_throttle_bucket
                               WHERE scope = 'APPLICANT' AND scope_key = ${budget.applicant})`.execute(trx);
      }
    });
  }

  async sendDueDigests(send: (text: string) => Promise<void>): Promise<number> {
    return runTx(this.db, 'DEFAULT', async (trx) => {
      const due = await sql<{
        scope_key: string;
        window_start: Date;
        suppressed_count: number;
      }>`SELECT scope_key, window_start, suppressed_count FROM ops.alert_throttle_bucket
        WHERE scope = 'GLOBAL_NON_P0' AND digest_due_at <= now() AND digest_sent_at IS NULL AND suppressed_count > 0
        ORDER BY window_start, scope_key FOR UPDATE SKIP LOCKED`.execute(trx);
      for (const row of due.rows) {
        await send(renderThrottleDigest({ suppressed: row.suppressed_count, windowStart: row.window_start }));
        await sql`UPDATE ops.alert_throttle_bucket SET digest_sent_at = now()
          WHERE scope = 'GLOBAL_NON_P0' AND scope_key = ${row.scope_key} AND window_start = ${row.window_start}`.execute(
          trx,
        );
      }
      return due.rows.length;
    });
  }

  async purge(): Promise<number> {
    const r =
      await sql`DELETE FROM ops.alert_throttle_bucket WHERE window_start < now() - interval '24 hours'`.execute(
        this.db,
      );
    return Number(r.numAffectedRows ?? 0);
  }
}
