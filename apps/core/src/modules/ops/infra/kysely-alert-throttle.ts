import type { Database } from '@prometheus/db';
import { sql } from 'kysely';
import type { UnalertedTicket } from '../app/alert-dispatcher.js';
import type { AlertThrottle } from '../app/alert-throttle.js';
import {
  APPLICANT_WINDOW_HOURS,
  GLOBAL_WINDOW_MINUTES,
  renderThrottleDigest,
  throttleVerdict,
  type ThrottleVerdict,
} from '../domain/alert-throttle.js';

/**
 * `ops.alert_throttle_bucket` (app_core: SELECT, INSERT, UPDATE, DELETE) and `ops.ticket_mark_alerted`. Lock order is always the global bucket, then the
 * applicant bucket, so two dispatchers on two replicas serialise on the global row and neither can overshoot the limit.
 */
export class KyselyAlertThrottle implements AlertThrottle {
  constructor(private readonly db: Database) {}

  async decide(ticket: UnalertedTicket): Promise<ThrottleVerdict> {
    if (ticket.priority === 'P0') return 'SEND';
    return this.db.transaction().execute(async (trx) => {
      await sql`INSERT INTO ops.alert_throttle_bucket (scope, scope_key, window_start)
        VALUES ('GLOBAL_NON_P0', '*', date_bin(${`${GLOBAL_WINDOW_MINUTES} minutes`}::interval, now(), '2000-01-01'::timestamptz))
        ON CONFLICT DO NOTHING`.execute(trx);
      const global = (
        await sql<{
          sent_count: number;
          window_start: Date;
        }>`SELECT sent_count, window_start FROM ops.alert_throttle_bucket
          WHERE scope = 'GLOBAL_NON_P0' AND scope_key = '*'
            AND window_start = date_bin(${`${GLOBAL_WINDOW_MINUTES} minutes`}::interval, now(), '2000-01-01'::timestamptz)
          FOR UPDATE`.execute(trx)
      ).rows[0];
      if (global === undefined) throw new Error('the global alert bucket vanished under its lock');
      const applicantPagedRecently =
        ticket.applicantId == null
          ? false
          : (
              await sql`SELECT 1 FROM ops.alert_throttle_bucket
                WHERE scope = 'APPLICANT' AND scope_key = ${ticket.applicantId}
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
          WHERE scope = 'GLOBAL_NON_P0' AND scope_key = '*' AND window_start = ${global.window_start}`.execute(
          trx,
        );
        if (ticket.applicantId != null) {
          await sql`INSERT INTO ops.alert_throttle_bucket (scope, scope_key, window_start, sent_count)
            VALUES ('APPLICANT', ${ticket.applicantId}, now(), 1) ON CONFLICT DO NOTHING`.execute(trx);
        }
      } else {
        await sql`UPDATE ops.alert_throttle_bucket SET suppressed_count = suppressed_count + 1,
            digest_due_at = coalesce(digest_due_at, window_start + ${`${GLOBAL_WINDOW_MINUTES} minutes`}::interval)
          WHERE scope = 'GLOBAL_NON_P0' AND scope_key = '*' AND window_start = ${global.window_start}`.execute(
          trx,
        );
        await sql`SELECT ops.ticket_mark_alerted(ARRAY[${ticket.id}]::uuid[])`.execute(trx);
      }
      return verdict;
    });
  }

  async giveBack(ticket: UnalertedTicket): Promise<void> {
    if (ticket.priority === 'P0') return;
    await this.db.transaction().execute(async (trx) => {
      await sql`UPDATE ops.alert_throttle_bucket SET sent_count = greatest(sent_count - 1, 0)
        WHERE scope = 'GLOBAL_NON_P0' AND scope_key = '*'
          AND window_start = date_bin(${`${GLOBAL_WINDOW_MINUTES} minutes`}::interval, now(), '2000-01-01'::timestamptz)`.execute(
        trx,
      );
      if (ticket.applicantId != null) {
        await sql`DELETE FROM ops.alert_throttle_bucket WHERE scope = 'APPLICANT' AND scope_key = ${ticket.applicantId}
          AND window_start = (SELECT max(window_start) FROM ops.alert_throttle_bucket
                               WHERE scope = 'APPLICANT' AND scope_key = ${ticket.applicantId})`.execute(trx);
      }
    });
  }

  async sendDueDigests(send: (text: string) => Promise<void>): Promise<number> {
    return this.db.transaction().execute(async (trx) => {
      const due = await sql<{
        window_start: Date;
        suppressed_count: number;
      }>`SELECT window_start, suppressed_count FROM ops.alert_throttle_bucket
        WHERE scope = 'GLOBAL_NON_P0' AND digest_due_at <= now() AND digest_sent_at IS NULL AND suppressed_count > 0
        ORDER BY window_start FOR UPDATE SKIP LOCKED`.execute(trx);
      for (const row of due.rows) {
        await send(renderThrottleDigest({ suppressed: row.suppressed_count, windowStart: row.window_start }));
        await sql`UPDATE ops.alert_throttle_bucket SET digest_sent_at = now()
          WHERE scope = 'GLOBAL_NON_P0' AND scope_key = '*' AND window_start = ${row.window_start}`.execute(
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
