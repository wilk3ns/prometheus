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

/**
 * ENG-T8 M-10, rule 9b: this buyer is a minor NOW, by the date of birth read under L1. Not the pending notice: the student may answer it between the correction and the payment, and still has no guardian
 * on the order. An order opened by a minor always asks for a guardian (checkout, parent link and pay page alike), so for one without a guardian only a correction can make this true.
 */
export async function buyerIsMinorIn(
  q: Executor,
  applicantId: string,
  isMinor: (dob: string) => boolean,
): Promise<boolean> {
  const r = await q
    .selectFrom('identity.applicant')
    .select('dob')
    .where('id', '=', applicantId)
    .executeTakeFirst();
  return r !== undefined && r.dob !== null && isMinor(r.dob);
}
