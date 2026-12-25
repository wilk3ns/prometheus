import { DbBusyError, runTx, type Database, type DB } from '@prometheus/db';
import { sql, type Transaction } from 'kysely';

/**
 * What a dispatcher writes when a page is settled (sent, or held back for the digest): first the record in `ops.ticket_page_sent`, which the ops-api login can neither write nor lock, then the stamp on the
 * ticket, whose row it can hold. Two statements and not only the definer's one: `lock_timeout` counts per wait, so a chain of short locks keeps the definer waiting until the statement timeout, and that rolls
 * back the record it wrote in the same statement (probe N-2, `t8-page-record.it.ts`).
 */
export async function recordPageIn(db: Database | Transaction<DB>, ticketId: string): Promise<void> {
  await sql`INSERT INTO ops.ticket_page_sent AS p (ticket_id, sent_at) VALUES (${ticketId}, now())
    ON CONFLICT (ticket_id) DO UPDATE SET sent_at = coalesce(p.sent_at, now())`.execute(db);
}

/** The whole wait for the ticket row, however many locks follow each other on it. */
const STAMP_BOUND = '2s';

/** Best effort: the back office shows the stamp, the dispatcher reads the record. */
export async function stampTicket(db: Database, ticketId: string): Promise<void> {
  try {
    await runTx(db, 'DEFAULT', async (trx) => {
      await sql`SELECT set_config('statement_timeout', ${STAMP_BOUND}, true)`.execute(trx);
      await sql`SELECT ops.ticket_mark_alerted(ARRAY[${ticketId}]::uuid[])`.execute(trx);
    });
  } catch (error) {
    if (!(error instanceof DbBusyError && error.failure === 'STATEMENT_TIMEOUT')) throw error;
  }
}
