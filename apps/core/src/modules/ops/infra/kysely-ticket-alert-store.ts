import type { Database } from '@prometheus/db';
import { sql } from 'kysely';
import type { TicketAlertStore, UnalertedTicket } from '../app/alert-dispatcher.js';
import type { TicketCounts } from '../app/ticket-counts.js';

/** How long a page stays owed for a ticket the ops-api moved before it was sent. It bounds the burst when the alert channel is switched on after a long time off. */
const MOVED_PAGE_OWED_FOR = '24 hours';

/**
 * A ticket whose page is owed: what the dispatcher sends and what `selfhost:status` counts as unsent. Claiming or closing a ticket of the core in the back office does not cancel its page
 * (`ops_moved_unpaged_at`, migration 0045): the login that may do so is the one some pages are about. A ticket the core resolves itself before the sweep is not paged.
 */
const PAGE_OWED = sql`tg_alert_sent_at IS NULL AND priority IN ('P0', 'P1')
  AND (status = 'OPEN' OR ops_moved_unpaged_at > now() - ${MOVED_PAGE_OWED_FOR}::interval)`;

/** `ops.discrepancy_ticket` (SELECT) and the SECURITY DEFINER `ops.ticket_mark_alerted` (EXECUTE granted to app_core). */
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

  /** How many P0 and P1 tickets are unresolved (open or claimed), and how many pages are owed. */
  async counts(): Promise<TicketCounts> {
    const r = await sql<{ open_p0: string; open_p1: string; unsent: string }>`
      SELECT count(*) FILTER (WHERE priority = 'P0' AND status IN ('OPEN', 'IN_PROGRESS')) AS open_p0,
             count(*) FILTER (WHERE priority = 'P1' AND status IN ('OPEN', 'IN_PROGRESS')) AS open_p1,
             count(*) FILTER (WHERE ${PAGE_OWED}) AS unsent
        FROM ops.discrepancy_ticket`.execute(this.db);
    const row = r.rows[0];
    return {
      openP0: Number(row?.open_p0 ?? 0),
      openP1: Number(row?.open_p1 ?? 0),
      unsentPages: Number(row?.unsent ?? 0),
    };
  }

  async markAlerted(ids: readonly string[]): Promise<void> {
    await sql`SELECT ops.ticket_mark_alerted(${ids}::uuid[])`.execute(this.db);
  }
}
