/**
 * Document retention clock of an applicant (ENG-T5 5.4): once EVERY active application has a final answer, the documents are
 * kept 180 days after the last decision when one of them is ACCEPTED and 90 days otherwise. The policy is a pure function over the
 * decisions, so the two sides that need it cannot disagree: Stage 6 `decide` reports the date it implies, and the vault's WF-21
 * retention sweep (the only writer of `vault.document.purge_after`) sets it. `apps` therefore never writes a vault table (TC-14
 * MEDIUM-2).
 */
import { toWholeSecond } from '@prometheus/kernel';

export const RETENTION_ACCEPTED_DAYS = 180;
export const RETENTION_OTHER_DAYS = 90;
const DAY_MS = 86_400_000;

/** Applications that no longer count when "every active application has a final answer" is decided. */
export const CLOSED_STATUSES: readonly string[] = [
  'SWAPPED_CLOSED',
  'CANCELLED_INELIGIBLE',
  'EXPIRED_MISSED_DEADLINE',
  'HANDED_OVER',
];
/** WAITLISTED is deliberately NOT final: the applicant may still be admitted or refused later. */
export const FINAL_OUTCOMES: readonly string[] = ['ACCEPTED', 'REJECTED', 'WITHDRAWN'];

export interface DecisionFacts {
  readonly status: string;
  readonly decisionOutcome: string | null;
  readonly decidedAt: Date | null;
}

/** `null` while any active application still waits for a final answer (or there is none). */
export function retentionPurgeAfter(applications: readonly DecisionFacts[]): Date | null {
  const active = applications.filter((a) => !CLOSED_STATUSES.includes(a.status));
  if (active.length === 0) return null;
  let last = 0;
  for (const a of active) {
    if (
      a.status !== 'DECISION_RECEIVED' ||
      a.decisionOutcome === null ||
      !FINAL_OUTCOMES.includes(a.decisionOutcome) ||
      a.decidedAt === null
    )
      return null;
    last = Math.max(last, a.decidedAt.getTime());
  }
  const days = active.some((a) => a.decisionOutcome === 'ACCEPTED')
    ? RETENTION_ACCEPTED_DAYS
    : RETENTION_OTHER_DAYS;
  return toWholeSecond(new Date(last + days * DAY_MS));
}
