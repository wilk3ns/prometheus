import type { Database } from '@prometheus/db';
import { sql } from 'kysely';
import type { BlockedErasure, RefundWatchStore, WatchedRefundRequest } from '../../settlement/ports.js';

/**
 * Art. 12(3) GDPR: the answer is due one CALENDAR month after the first request. Calendar arithmetic on a timestamptz follows the
 * SESSION time zone, so the month is added on the UTC wall clock: the deadline never depends on how the pool is configured.
 */
export const DSR_DEADLINE_SQL = `((a.first_deletion_requested_at AT TIME ZONE 'UTC') + interval '1 month') AT TIME ZONE 'UTC'`;

/** Reads of the escalation ladder (TC-21 B-7). No PII: ids, the category, ages (database clock) and the amount. */
export class KyselyRefundWatchStore implements RefundWatchStore {
  constructor(private readonly db: Database) {}

  async pendingRequests(): Promise<readonly WatchedRefundRequest[]> {
    const r = await sql<{
      id: string;
      category: WatchedRefundRequest['category'];
      amount: string | null;
      age_s: string;
    }>`
      SELECT id, category, amount_eur_cents::text AS amount, extract(epoch FROM now() - created_at)::bigint::text AS age_s
        FROM commerce.refund_approval_request WHERE status = 'PENDING_APPROVAL' ORDER BY created_at, id LIMIT 500`.execute(
      this.db,
    );
    return r.rows.map((x) => ({
      id: x.id,
      category: x.category,
      amountCents: x.amount === null ? null : Number(x.amount),
      ageS: Number(x.age_s),
    }));
  }

  /** The join mirrors `factsIn` of the erasure store: an obligation of the applicant's orders in AWAITING_APPROVAL. */
  async blockedErasures(): Promise<readonly BlockedErasure[]> {
    const r = await sql<{ applicant_id: string; deadline: Date; age_s: string; request_ids: string[] }>`
      SELECT o.applicant_id, ${sql.raw(DSR_DEADLINE_SQL)} AS deadline,
             extract(epoch FROM now() - a.first_deletion_requested_at)::bigint::text AS age_s,
             array_agg(DISTINCT so.refund_approval_request_id::text ORDER BY so.refund_approval_request_id::text) AS request_ids
        FROM commerce.settlement_obligation so
        JOIN commerce."order" o ON o.id = so.order_id
        JOIN identity.applicant a ON a.id = o.applicant_id
       WHERE so.status = 'AWAITING_APPROVAL' AND a.first_deletion_requested_at IS NOT NULL
       GROUP BY o.applicant_id, a.first_deletion_requested_at
       ORDER BY a.first_deletion_requested_at LIMIT 500`.execute(this.db);
    return r.rows.map((x) => ({
      applicantId: x.applicant_id,
      requestIds: x.request_ids,
      dsrDeadlineAt: x.deadline,
      ageS: Number(x.age_s),
    }));
  }

  async applicantsWithOpenErasureTickets(): Promise<readonly string[]> {
    const r = await sql<{ applicant_id: string }>`
      SELECT DISTINCT applicant_id FROM ops.discrepancy_ticket
       WHERE category IN ('REFUND_BLOCKS_ERASURE', 'REFUND_BLOCKS_ERASURE_D20')
         AND status IN ('OPEN', 'IN_PROGRESS') AND applicant_id IS NOT NULL`.execute(this.db);
    return r.rows.map((x) => x.applicant_id);
  }
}
