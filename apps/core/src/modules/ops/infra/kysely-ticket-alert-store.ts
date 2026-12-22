import type { Database } from '@prometheus/db';
import { sql } from 'kysely';
import type { TicketAlertStore, UnalertedTicket } from '../app/alert-dispatcher.js';
import type { TicketCounts } from '../app/ticket-counts.js';

/** A ticket whose page is owed: what the dispatcher sends and what `selfhost:status` counts as unsent. */
const PAGE_OWED = sql`tg_alert_sent_at IS NULL AND status = 'OPEN' AND priority IN ('P0', 'P1')`;

/** `ops.discrepancy_ticket` (SELECT) and the SECURITY DEFINER `ops.ticket_mark_alerted` (EXECUTE granted to app_core). */
export class KyselyTicketAlertStore implements TicketAlertStore {
  constructor(private readonly db: Database) {}

  async unalerted(limit: number): Promise<readonly UnalertedTicket[]> {
    const r = await sql<{
      id: string;
      priority: string;
      category: string;
      tg_digest_roll_count: number;
      applicant_id: string | null;
    }>`
      SELECT id, priority, category, tg_digest_roll_count, applicant_id FROM ops.discrepancy_ticket
       WHERE ${PAGE_OWED}
       ORDER BY created_at, id LIMIT ${limit}`.execute(this.db);
    return r.rows.map((t) => ({
      id: t.id,
      priority: t.priority,
      category: t.category,
      rollCount: t.tg_digest_roll_count,
      applicantId: t.applicant_id,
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
