import type { Database } from '@prometheus/db';
import type { ErasuresPayload, LedgerRow } from '@prometheus/erasures-export';
import { sql } from 'kysely';
import type { ErasuresSource } from '../app/erasures-exporter.js';

/** The instant with all six digits, so the same instant is the same text in every export. */
const utc = (column: 'erased_at' | 'first_deletion_requested_at') =>
  sql<string>`to_char(${sql.ref(column)} AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00'`;

/** The ledger through its definer (`app_core` has no privilege on the table), and the requests a refund still holds. One statement: one snapshot, so nobody is missing from both. */
export class KyselyErasuresSource implements ErasuresSource {
  constructor(private readonly db: Database) {}

  async read(): Promise<ErasuresPayload> {
    const rows = await sql<{ kind: LedgerRow['kind'] | 'PENDING'; subject: string; at: string }>`
      SELECT kind, subject_id::text AS subject, ${utc('erased_at')} AS at FROM compliance.read_erasure_ledger()
      UNION ALL
      SELECT 'PENDING', id::text, ${utc('first_deletion_requested_at')}
        FROM identity.applicant WHERE first_deletion_requested_at IS NOT NULL
      ORDER BY 3, 1, 2`.execute(this.db);
    return {
      ledger: rows.rows.flatMap(({ kind, subject, at }) =>
        kind === 'PENDING' ? [] : [{ kind, subjectId: subject, erasedAt: at }],
      ),
      pending: rows.rows.flatMap(({ kind, subject, at }) =>
        kind === 'PENDING' ? [{ applicantId: subject, requestedAt: at }] : [],
      ),
    };
  }
}
