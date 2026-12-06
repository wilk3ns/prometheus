import type { DB } from '@prometheus/db';
import { sql, type Transaction } from 'kysely';

/**
 * ENG-T4 Q4 writer used by commerce's WF-01 OrderPaid inside its SERIALIZABLE commit: a paid order sets the
 * MONOTONIC entitlement `paid_bonus_available = true` (keeping `chk_voice_seconds_cap` at 980 s forever). Taking the
 * single bonus call flips `paid_bonus_used` (slot acquisition), so a paying student gets exactly one bonus call.
 * No-op when the applicant has no quota row (deleted account or profile never completed).
 */
export async function grantPaidVoiceBonusIn(trx: Transaction<DB>, applicantId: string): Promise<void> {
  await trx
    .updateTable('intake.voice_quota')
    .set({ paid_bonus_available: true, updated_at: sql`now()` })
    .where('applicant_id', '=', applicantId)
    .where('paid_bonus_available', '=', false)
    .execute();
}
