import type { Database } from '@prometheus/db';
import { sql } from 'kysely';
import { ALERT_CLAIM_MS, type TicketAlertStore, type UnalertedTicket } from '../app/alert-dispatcher.js';
import type { TicketCounts } from '../app/ticket-counts.js';

/** How long a page stays owed for a ticket the ops-api moved before it was sent. It bounds the burst when the alert channel is switched on after a long time off. */
const MOVED_PAGE_OWED_FOR = '24 hours';

const CLAIM_WINDOW = sql`${ALERT_CLAIM_MS}::float8 * interval '1 millisecond'`;

/**
 * A ticket whose page did not go out: what `selfhost:status` counts as unsent. The record of 0046 says so, and the stamp for a ticket paged before it. Claiming or closing a ticket of the core in the back office does not cancel its page
 * (`ops_moved_unpaged_at`, migration 0045): the login that may do so is the one some pages are about. A ticket the core resolves itself before the sweep is not paged.
 */
const PAGE_UNSENT = sql`tg_alert_sent_at IS NULL AND priority IN ('P0', 'P1')
  AND (status = 'OPEN' OR ops_moved_unpaged_at > now() - ${MOVED_PAGE_OWED_FOR}::interval)
  AND NOT EXISTS (SELECT 1 FROM ops.ticket_page_sent p WHERE p.ticket_id = discrepancy_ticket.id AND p.sent_at IS NOT NULL)`;

/** Unsent, and no replica is sending it: a claim that outlived its window belonged to one that died, and the page is owed again. */
const PAGE_OWED = sql`${PAGE_UNSENT}
  AND NOT EXISTS (SELECT 1 FROM ops.ticket_page_sent p WHERE p.ticket_id = discrepancy_ticket.id AND p.claimed_at >= now() - ${CLAIM_WINDOW})`;

/** `ops.discrepancy_ticket` (SELECT), `ops.ticket_page_sent` (SELECT, INSERT, UPDATE; the ops-api: nothing) and the SECURITY DEFINER `ops.ticket_mark_alerted` (EXECUTE granted to app_core). */
export class KyselyTicketAlertStore implements TicketAlertStore {
  constructor(private readonly db: Database) {}

  /** The tickets of the core first: the ops-api can raise any number of its own and must not push the others out of the batch. */
  async unalerted(limit: number): Promise<readonly UnalertedTicket[]> {
    const r = await sql<{
      id: string;
      priority: string;
      category: string;
      tg_digest_roll_count: number;
      applicant_id: string | null;
      raised_by_ops: boolean;
    }>`
      SELECT id, priority, category, tg_digest_roll_count, applicant_id, raised_by_ops FROM ops.discrepancy_ticket
       WHERE ${PAGE_OWED}
       ORDER BY raised_by_ops, created_at, id LIMIT ${limit}`.execute(this.db);
    return r.rows.map((t) => ({
      id: t.id,
      priority: t.priority,
      category: t.category,
      rollCount: t.tg_digest_roll_count,
      applicantId: t.applicant_id,
      raisedByOps: t.raised_by_ops,
    }));
  }

  /** How many P0 and P1 tickets are unresolved (open or claimed), and how many pages did not go out. */
  async counts(): Promise<TicketCounts> {
    const r = await sql<{ open_p0: string; open_p1: string; unsent: string }>`
      SELECT count(*) FILTER (WHERE priority = 'P0' AND status IN ('OPEN', 'IN_PROGRESS')) AS open_p0,
             count(*) FILTER (WHERE priority = 'P1' AND status IN ('OPEN', 'IN_PROGRESS')) AS open_p1,
             count(*) FILTER (WHERE ${PAGE_UNSENT}) AS unsent
        FROM ops.discrepancy_ticket`.execute(this.db);
    const row = r.rows[0];
    return {
      openP0: Number(row?.open_p0 ?? 0),
      openP1: Number(row?.open_p1 ?? 0),
      unsentPages: Number(row?.unsent ?? 0),
    };
  }

  async claim(ticketId: string): Promise<boolean> {
    const r = await sql`INSERT INTO ops.ticket_page_sent (ticket_id) VALUES (${ticketId})
      ON CONFLICT (ticket_id) DO UPDATE SET claimed_at = now()
        WHERE ticket_page_sent.sent_at IS NULL AND ticket_page_sent.claimed_at < now() - ${CLAIM_WINDOW}
      RETURNING 1`.execute(this.db);
    return r.rows.length > 0;
  }

  async release(ticketId: string): Promise<void> {
    await sql`UPDATE ops.ticket_page_sent SET claimed_at = '-infinity' WHERE ticket_id = ${ticketId} AND sent_at IS NULL`.execute(
      this.db,
    );
  }

  /** Records the page and stamps the ticket unless somebody holds its row; it waits for nobody. */
  async markAlerted(ticketId: string): Promise<void> {
    await sql`SELECT ops.ticket_mark_alerted(ARRAY[${ticketId}]::uuid[])`.execute(this.db);
  }
}
