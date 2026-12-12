import type { DB } from '@prometheus/db';
import type { Transaction } from 'kysely';
import { PRE_SUBMISSION_STATUSES } from '../domain/translation-waiver.js';
import { syncReadinessIn } from './checklist-store.js';
import { applyTranslationWaiverIn } from './translation-waiver.js';

type Trx = Transaction<DB>;

/**
 * Carry C-3 / reviewer M-A4 LOW-4: a diploma that leaves the vault (a retention purge, a document delete) may have been the basis of a system waiver.
 * Re-evaluates every pre-submission application of `applicantIds` INSIDE the caller's transaction (the one that removed the document): the L4 locks
 * of those applications ascending (the lock order of WF-04 and WF-02), the waiver rule, then the readiness recompute (a reverted item regresses a
 * READY_TO_SUBMIT application). Returns the applications that changed.
 */
export async function reevaluateWaiversAfterDocumentLossIn(
  trx: Trx,
  applicantIds: readonly string[],
): Promise<string[]> {
  if (applicantIds.length === 0) return [];
  const locked = await trx
    .selectFrom('apps.application')
    .select('id')
    .where('applicant_id', 'in', [...applicantIds])
    .where('status', 'in', [...PRE_SUBMISSION_STATUSES])
    .orderBy('id')
    .forUpdate()
    .execute();
  const ids = locked.map((r) => r.id);
  const changed = await applyTranslationWaiverIn(trx, ids);
  for (const applicationId of changed) await syncReadinessIn(trx, applicationId);
  return changed;
}
