import type { Database } from '@prometheus/db';
import { sql } from 'kysely';
import type { DeletionAuditStore } from '../../settlement/ports.js';

/** `DeletionAuditStore` over the application pool: the two statements of the U-2 part of the settlement audit. */
export class KyselyDeletionAuditStore implements DeletionAuditStore {
  constructor(private readonly db: Database) {}

  async clearStaleDeletionFlags(olderThan: Date): Promise<number> {
    const cleared = await sql`
      UPDATE identity.applicant SET deletion_requested_at = NULL
       WHERE deletion_requested_at < ${olderThan}`.execute(this.db);
    return Number(cleared.numAffectedRows ?? 0n);
  }

  async dsrOverdue(
    now: Date,
    firstRequestedBefore: Date,
  ): Promise<ReadonlyArray<{ readonly id: string; readonly days: number }>> {
    const due = await sql<{ id: string; days: number }>`
      SELECT id, floor(extract(epoch FROM (${now}::timestamptz - first_deletion_requested_at)) / 86400)::int AS days
        FROM identity.applicant
       WHERE first_deletion_requested_at <= ${firstRequestedBefore}
       ORDER BY first_deletion_requested_at
       LIMIT 100`.execute(this.db);
    return due.rows;
  }
}
