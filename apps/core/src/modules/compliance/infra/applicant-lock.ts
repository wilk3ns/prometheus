import { sql, type Transaction } from 'kysely';
import type { DB } from '@prometheus/db';

/**
 * L1 of the REJECTED-evidence writer: the applicant `FOR NO KEY UPDATE`, only while no erasure is in progress. `D3b`
 * locks the same row `FOR UPDATE`, so the two exclude each other and no unredacted evidence appears for an erased
 * applicant. `orderId` set locks the applicant THROUGH the order (a parent's /pay/checkout). `false` = the applicant
 * is gone / mid-deletion and the caller must write nothing.
 */
export async function lockLiveApplicant(
  trx: Transaction<DB>,
  applicantId: string,
  orderId: string | null,
): Promise<boolean> {
  const locked =
    orderId === null
      ? await sql<{ id: string }>`
          SELECT a.id FROM identity.applicant a
           WHERE a.id = ${applicantId}::uuid AND a.deletion_requested_at IS NULL
             FOR NO KEY UPDATE`.execute(trx)
      : await sql<{ id: string }>`
          SELECT a.id FROM identity.applicant a
            JOIN commerce."order" o ON o.applicant_id = a.id
           WHERE o.id = ${orderId}::uuid AND a.deletion_requested_at IS NULL
             FOR NO KEY UPDATE OF a, o`.execute(trx);
  return locked.rows.length > 0;
}
