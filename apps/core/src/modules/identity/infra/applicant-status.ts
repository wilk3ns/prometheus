import type { DB } from '@prometheus/db';
import type { Transaction } from 'kysely';

/**
 * ENG-T4 §4.3 WF-01 step 3 writer (commerce's SERIALIZABLE OrderPaid commit): a paid order makes the applicant an
 * `ACTIVE_APPLICANT` (add-on pricing from then on). Never touches an incomplete profile (`chk_status_gate`).
 */
export async function markActiveApplicantIn(trx: Transaction<DB>, applicantId: string): Promise<void> {
  await trx
    .updateTable('identity.applicant')
    .set({ status: 'ACTIVE_APPLICANT' })
    .where('id', '=', applicantId)
    .where('profile_completed_at', 'is not', null)
    .where('status', '<>', 'ACTIVE_APPLICANT')
    .execute();
}
