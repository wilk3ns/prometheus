/**
 * Has the STUDENT started the guided hand-over of an application? The submission pack locks the swap (`swap_locked_at`) once, and only the student's own pack route or the
 * Stage 6 submission writes it, so a set lock is the record that the student asked for the hand-over.
 *
 * T6 interim for `signoff_consent_log` (technical-consultant ruling 2026-12-12): docs/08 section 4 binds portal EXECUTION to a recorded written consent, T6 has no executor and no
 * sign-off log, and the platform never records a submission for a student who did not ask for one. The predicate is replaced when the sign-off log lands. Pure.
 */
export const studentHandoverStarted = (lock: { readonly swapLockedAt: Date | null }): boolean =>
  lock.swapLockedAt !== null;
