import type { Database } from '@prometheus/db';
import { sql } from 'kysely';
import type { TicketAlertStore, UnalertedTicket } from '../app/alert-dispatcher.js';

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
       WHERE tg_alert_sent_at IS NULL AND status = 'OPEN' AND priority IN ('P0', 'P1')
       ORDER BY created_at, id LIMIT ${limit}`.execute(this.db);
    return r.rows.map((t) => ({
      id: t.id,
      priority: t.priority,
      category: t.category,
      rollCount: t.tg_digest_roll_count,
      applicantId: t.applicant_id,
    }));
  }

  async markAlerted(ids: readonly string[]): Promise<void> {
    await sql`SELECT ops.ticket_mark_alerted(${ids}::uuid[])`.execute(this.db);
  }
}
