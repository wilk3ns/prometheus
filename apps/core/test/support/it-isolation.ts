import { adminSql } from '@prometheus/db/testing';

/**
 * The integration files share ONE database. A file that raises tickets, arms timers or queues blob erasures leaves them for the next file,
 * whose own assertions then see a backlog that depends on file order (the full-run failures of t5-mc-carry, t5-vault-erasure and t6-telegram).
 * A file takes `fileClock()` in `beforeAll` and calls `retireStateSince(clock)` in `afterAll`: everything it created since is retired.
 */
export const fileClock = (): string => adminSql('SELECT clock_timestamp()::text');

/**
 * Retires what a file created since `since` (rows of other files are never touched):
 *  - live timers and open tickets and queued blob erasures (what the sweeps of the NEXT file would page or work through first);
 *  - its orders, from the orphan-intent sweep (a batch of 20 per run, oldest first: 400 orders of one file push a later file's own order out of
 *    its 40 loops);
 *  - its applications still `PAID_RESOLVING_REQ` (the recording harness never runs WF-02 for them, and the restart sweep of a later file would
 *    start hundreds of real runs for them and starve its own).
 */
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
  adminSql(
    `INSERT INTO commerce.intent_sweep (order_id, passes, intents_found, intents_cancelled)
     SELECT id, 2, 0, 0 FROM commerce."order" WHERE created_at >= '${since}'::timestamptz
     ON CONFLICT (order_id) DO NOTHING`,
  );
  adminSql(
    `UPDATE apps.application SET status = 'CANCELLED_INELIGIBLE', updated_at = now()
      WHERE created_at >= '${since}'::timestamptz AND status = 'PAID_RESOLVING_REQ'`,
  );
}

/**
 * For a file that drives the orphan-intent sweep itself: every order that exists before it starts counts as fully swept, so its own orders are
 * the only candidates and its duration does not grow with the files that ran before it (900 left-over orders, examined twice, exceed 60 s).
 */
export function retireEarlierOrdersFromSweep(): void {
  adminSql(
    `INSERT INTO commerce.intent_sweep (order_id, passes, intents_found, intents_cancelled)
     SELECT id, 2, 0, 0 FROM commerce."order"
     ON CONFLICT (order_id) DO UPDATE SET passes = 2`,
  );
}
