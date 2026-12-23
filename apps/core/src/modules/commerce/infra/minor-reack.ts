import type { Executor } from './executor.js';

/**
 * ENG-T8 M-10: an ops correction made this applicant a minor and they have not answered the minor notice yet. Read under L1 where a money decision depends on it: the correction writes the column while it
 * holds the same lock.
 */
export async function minorReackPendingIn(q: Executor, applicantId: string): Promise<boolean> {
  const r = await q
    .selectFrom('identity.applicant')
    .select('minor_reack_required_at')
    .where('id', '=', applicantId)
    .executeTakeFirst();
  return r !== undefined && r.minor_reack_required_at !== null;
}
