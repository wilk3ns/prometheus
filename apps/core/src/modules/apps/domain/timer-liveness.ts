/**
 * The application statuses in which a timer of an application-targeted kind still means something (TC-18 6.6). A timer that fires
 * after the application moved on (submitted, swapped, erased by U-2) is suppressed before its handler runs. A kind absent from the
 * table (commerce kinds, `BLUEPRINT_CONSOLIDATE_3M`, `SCENARIO_A_REMINDER_48H`) is never suppressed by status. Each M-A kind is
 * added by its author. Pure data.
 */
export const APPLICATION_TIMER_LIVE: Readonly<Record<string, readonly string[]>> = {
  DEADLINE_14D: ['PAID_RESOLVING_REQ', 'OPS_REVIEW_REQ', 'COLLECTING_DOCS', 'READY_TO_SUBMIT'],
  DEADLINE_72H: ['PAID_RESOLVING_REQ', 'OPS_REVIEW_REQ', 'COLLECTING_DOCS', 'READY_TO_SUBMIT'],
  APP_DEADLINE: ['PAID_RESOLVING_REQ', 'OPS_REVIEW_REQ', 'COLLECTING_DOCS', 'READY_TO_SUBMIT'],
  PORTAL_CHECK_7D: ['SUBMITTED'],
  // the handler re-checks; an application that left the wait (checklist ready, swapped, erased) has nothing to escalate
  BLUEPRINT_COLD_ESCALATE: ['PAID_RESOLVING_REQ', 'OPS_REVIEW_REQ'],
};
