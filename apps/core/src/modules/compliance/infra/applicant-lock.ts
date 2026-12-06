import { sql, type Transaction } from 'kysely';
import type { DB } from '@prometheus/db';

/**
 * L1 (then L2) of the REJECTED-evidence writer: the applicant `FOR NO KEY UPDATE`, only while no erasure is in
 * progress. `D3b` locks the same row `FOR UPDATE`, so the two exclude each other and no unredacted evidence appears
 * for an erased applicant. `orderId` set locks the applicant THROUGH the order (a parent's /pay/checkout): the
 * applicant id is read UNLOCKED, L1 is taken, THEN the order (L2), and the order is re-read under its lock. One
 * statement locking both rows would leave the order of the two locks to the planner (M-12: L1 after L2 is forbidden).
 * `false` = the order / applicant is gone or mid-deletion and the caller must write nothing.
 */
export async function lockLiveApplicant(
  trx: Transaction<DB>,
  applicantId: string,
  orderId: string | null,
): Promise<boolean> {
  let target = applicantId;
  if (orderId !== null) {
    const owner = await sql<{ applicant_id: string | null }>`
      SELECT applicant_id FROM commerce."order" WHERE id = ${orderId}::uuid`.execute(trx);
    const ownerId = owner.rows[0]?.applicant_id;
    if (ownerId === undefined || ownerId === null) return false;
    target = ownerId;
  }
  const l1 = await sql<{ id: string }>`
    SELECT a.id FROM identity.applicant a
     WHERE a.id = ${target}::uuid AND a.deletion_requested_at IS NULL
       FOR NO KEY UPDATE`.execute(trx);
  if (l1.rows.length === 0) return false;
  if (orderId === null) return true;
  const l2 = await sql<{ applicant_id: string | null }>`
    SELECT applicant_id FROM commerce."order" WHERE id = ${orderId}::uuid FOR NO KEY UPDATE`.execute(trx);
  return l2.rows[0]?.applicant_id === target;
}
