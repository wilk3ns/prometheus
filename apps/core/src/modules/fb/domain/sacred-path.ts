import type { FeedbackSuppressionReason } from '@prometheus/contracts';

/**
 * Sacred-path suppression (ENG-T6 5.2): moments in which asking a student to rate us is wrong, whatever the fatigue state says. Facts are read by
 * the caller (never from the client, except `afterServerError`, which only ever SUPPRESSES). The first true fact in this order decides.
 */
export interface SacredFacts {
  /** An open, unsubmitted application with an official deadline within 72 hours. */
  readonly deadlinePanic: boolean;
  /** The applicant has never paid. */
  readonly prePaid: boolean;
  /** A Scenario A item or a refund / dispute is open or recent. */
  readonly scenarioAOrRefund: boolean;
  /** A decision `REJECTED` was recorded within the last day. */
  readonly day0Rejected: boolean;
  /** The surface the student is on has just failed (5xx). */
  readonly afterServerError: boolean;
}

export function sacredSuppression(f: SacredFacts): FeedbackSuppressionReason | null {
  if (f.afterServerError) return 'AFTER_SERVER_ERROR';
  if (f.deadlinePanic) return 'DEADLINE_PANIC';
  if (f.scenarioAOrRefund) return 'SCENARIO_A_OR_REFUND';
  if (f.day0Rejected) return 'DAY0_REJECTED';
  if (f.prePaid) return 'PRE_PAID';
  return null;
}

/** The counselor answers worth a rating are the ones a model wrote and the validator passed; a handover, a fallback or a block is never rated. */
export function counselorReplyRatable(result: string): boolean {
  return result === 'PASSED' || result === 'REPAIRED';
}
