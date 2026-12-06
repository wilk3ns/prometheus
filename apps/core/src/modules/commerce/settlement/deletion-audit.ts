import type { Database } from '@prometheus/db';
import { sql } from 'kysely';
import { DSR_ESCALATION_DAYS } from '../domain/erasure.js';

/** `D-CLEAR`: an erasure request that never completed stops blocking the account after this long (ENG-T4 §5). */
export const DELETION_FLAG_TTL_MS = 10 * 60_000;

export interface DeletionAuditOutcome {
  readonly flagsCleared: number;
  readonly dsrClocksReset: number;
  readonly dsrEscalations: number;
}

/**
 * The U-2 part of the 60 s `settlementAudit` sweep (ENG-T4 §5):
 *  - `D-CLEAR`: `deletion_requested_at` older than 10 min is withdrawn, so a refused or abandoned request does not freeze
 *    the account (new quotes, orders and checkouts are refused only while the flag is set);
 *  - the sticky GDPR Art. 12(3) clock `first_deletion_requested_at` (M-k) is reset once no refund is owed any more, and
 *    that resolution is a P1 `ACCOUNT_DELETE_BLOCK_RESOLVED` (the erasure itself is not auto-run: Ops contacts the
 *    data subject; quote/order withdrawals reset the clock elsewhere and stay silent);
 *  - while it is still owed, a P0 per applicant per UTC day from day 20 (the answer is due within one month).
 * Alert dedupe is in process memory (a repeated P0 after a restart is harmless, a lost one is not).
 */
export class DeletionAudit {
  private readonly escalatedOn = new Map<string, string>();

  constructor(
    private readonly db: Database,
    private readonly log: (event: Record<string, unknown>) => void,
  ) {}

  async run(now: Date): Promise<DeletionAuditOutcome> {
    const cleared = await sql`
      UPDATE identity.applicant SET deletion_requested_at = NULL
       WHERE deletion_requested_at < ${new Date(now.getTime() - DELETION_FLAG_TTL_MS)}`.execute(this.db);
    // RETURNING: every reset is the resolution of a blocked erasure that nobody completes (the flag is long cleared)
    const reset = await sql<{ id: string; first_requested_at: Date; days_open: number }>`
      WITH old AS (
        SELECT a.id, a.first_deletion_requested_at AS first_requested_at
          FROM identity.applicant a
         WHERE a.first_deletion_requested_at IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM commerce.settlement_obligation so
                             JOIN commerce."order" o ON o.id = so.order_id
                            WHERE o.applicant_id = a.id AND so.status = 'MANUAL_PAYOUT_REQUIRED')
           FOR UPDATE OF a)
      UPDATE identity.applicant a SET first_deletion_requested_at = NULL
        FROM old WHERE a.id = old.id
      RETURNING a.id, old.first_requested_at,
                floor(extract(epoch FROM (${now}::timestamptz - old.first_requested_at)) / 86400)::int AS days_open`.execute(
      this.db,
    );
    for (const r of reset.rows) {
      this.log({
        event: 'ACCOUNT_DELETE_BLOCK_RESOLVED',
        severity: 'P1',
        applicantId: r.id,
        firstRequestedAt: new Date(r.first_requested_at).toISOString(),
        daysOpen: r.days_open,
      });
    }
    const day = now.toISOString().slice(0, 10);
    const due = await sql<{ id: string; days: number }>`
      SELECT id, floor(extract(epoch FROM (${now}::timestamptz - first_deletion_requested_at)) / 86400)::int AS days
        FROM identity.applicant
       WHERE first_deletion_requested_at <= ${new Date(now.getTime() - DSR_ESCALATION_DAYS * 86_400_000)}
       ORDER BY first_deletion_requested_at
       LIMIT 100`.execute(this.db);
    const live = new Set(due.rows.map((r) => r.id));
    for (const id of this.escalatedOn.keys()) if (!live.has(id)) this.escalatedOn.delete(id);
    let escalations = 0;
    for (const r of due.rows) {
      if (this.escalatedOn.get(r.id) === day) continue;
      this.escalatedOn.set(r.id, day);
      escalations += 1;
      this.log({
        event: 'ACCOUNT_DELETE_DSR_ESCALATION',
        severity: 'P0',
        applicantId: r.id,
        daysSinceFirstRequest: r.days,
        slaDays: 30,
      });
    }
    return {
      flagsCleared: Number(cleared.numAffectedRows ?? 0n),
      dsrClocksReset: reset.rows.length,
      dsrEscalations: escalations,
    };
  }
}
