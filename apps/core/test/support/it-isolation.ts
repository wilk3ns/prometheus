import { adminSql } from '@prometheus/db/testing';

/**
 * The integration files share ONE database. A file that raises tickets, arms timers or queues blob erasures leaves them for the next file,
 * whose own assertions then see a backlog that depends on file order (the full-run failures of t5-mc-carry, t5-vault-erasure and t6-telegram).
 * A file takes `fileClock()` in `beforeAll` and calls `retireStateSince(clock)` in `afterAll`: everything it created since is retired.
 */
export const fileClock = (): string => adminSql('SELECT clock_timestamp()::text');

/** Retires the live timers, open tickets and queued blob erasures created since `since` (rows of other files are never touched). */
export function retireStateSince(since: string): void {
  adminSql(
    `UPDATE apps.due_timer SET cancelled_at = now()
      WHERE created_at >= '${since}'::timestamptz AND fired_at IS NULL AND cancelled_at IS NULL`,
  );
  adminSql(
    `UPDATE ops.discrepancy_ticket
        SET status = 'RESOLVED', resolved_at = now(), updated_at = now(), tg_alert_sent_at = coalesce(tg_alert_sent_at, now())
      WHERE created_at >= '${since}'::timestamptz AND status IN ('OPEN', 'IN_PROGRESS')`,
  );
  adminSql(`DELETE FROM vault.blob_erasure_queue WHERE enqueued_at >= '${since}'::timestamptz`);
}
