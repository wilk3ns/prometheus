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

/** An application that was handed over AFTER a final answer: its decision still counts (architect M-A4 C1 M-1). */
function isDecidedHandOver(a: DecisionFacts): boolean {
  return (
    a.status === 'HANDED_OVER' &&
    a.decisionOutcome !== null &&
    FINAL_OUTCOMES.includes(a.decisionOutcome) &&
    a.decidedAt !== null
  );
}

/**
 * `null` while any active application still waits for a final answer (or there is none). A HANDED_OVER application with a final outcome and
 * a decision date counts as decided, so an applicant whose applications were handed over before the fill pass ran still gets a clock; one
 * without a decision stays closed. The recompute (MOVE) never moves such an applicant's clock: the document store guards that in its UPDATE.
 */
export function retentionPurgeAfter(applications: readonly DecisionFacts[]): Date | null {
  const active = applications.filter((a) => !CLOSED_STATUSES.includes(a.status) || isDecidedHandOver(a));
  if (active.length === 0) return null;
  let last = 0;
  for (const a of active) {
    if (
      (a.status !== 'DECISION_RECEIVED' && !isDecidedHandOver(a)) ||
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

/** Legal's clock of an applicant who never got an answer: documents are kept 90 days after the LAST application closed. */
export const RETENTION_CLOSED_DAYS = 90;
/** An unanswered application is abandoned 270 days after its official window closed (never earlier than a year after the upload). */
export const RETENTION_ABANDONED_AFTER_WINDOW_DAYS = 270;
export const RETENTION_ABANDONED_MIN_DOCUMENT_AGE_DAYS = 365;

export interface UndecidedFacts {
  readonly status: string;
  /** Stamped by the status trigger when the application closed (`SWAPPED_CLOSED`, `CANCELLED_INELIGIBLE`, `EXPIRED_MISSED_DEADLINE`). */
  readonly closedAt: Date | null;
  /** The official window close (`apps.application.official_deadline_at`). */
  readonly officialDeadlineAt: Date | null;
}

/** True once an application that never got an answer is past `window close + 270 days` (the SQL twin lives in the document store). */
export function isAbandoned(app: UndecidedFacts, now: Date): boolean {
  return (
    app.status !== 'DECISION_RECEIVED' &&
    app.status !== 'HANDED_OVER' &&
    !CLOSED_STATUSES.includes(app.status) &&
    app.officialDeadlineAt !== null &&
    app.officialDeadlineAt.getTime() + RETENTION_ABANDONED_AFTER_WINDOW_DAYS * DAY_MS <= now.getTime()
  );
}

/**
 * The clock of a document whose applicant has NO decision (the decided clock is {@link retentionPurgeAfter}), or `null` while no clock applies:
 *  - every application closed without an answer: `max(closed_at) + 90 d`;
 *  - every open application abandoned: `GREATEST(max(window close) + 270 d, document.created_at + 365 d)`.
 * `HANDED_OVER` and any decided application keep their own clocks (the Stage 8 ZIP preserves `purge_after`, never clears or extends it).
 */
export function undecidedPurgeAfter(
  applications: readonly UndecidedFacts[],
  documentCreatedAt: Date,
  now: Date,
): Date | null {
  if (applications.length === 0) return null;
  if (applications.some((a) => a.status === 'HANDED_OVER' || a.status === 'DECISION_RECEIVED')) return null;
  const open = applications.filter((a) => !CLOSED_STATUSES.includes(a.status));
  if (open.length === 0) {
    if (applications.some((a) => a.closedAt === null)) return null;
    const last = Math.max(...applications.map((a) => (a.closedAt as Date).getTime()));
    return toWholeSecond(new Date(last + RETENTION_CLOSED_DAYS * DAY_MS));
  }
  if (!open.every((a) => isAbandoned(a, now))) return null;
  const windowEnd = Math.max(...open.map((a) => (a.officialDeadlineAt as Date).getTime()));
  return toWholeSecond(
    new Date(
      Math.max(
        windowEnd + RETENTION_ABANDONED_AFTER_WINDOW_DAYS * DAY_MS,
        documentCreatedAt.getTime() + RETENTION_ABANDONED_MIN_DOCUMENT_AGE_DAYS * DAY_MS,
      ),
    ),
  );
}
