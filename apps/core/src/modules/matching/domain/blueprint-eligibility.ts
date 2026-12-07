import type { EquivalencyPolicy, ExclusionReason, ReasonCode } from '@prometheus/contracts';
import {
  deadlineTooClose,
  gpaBelowHardMinimum,
  predictedGradesBlocked,
  priorFieldFit,
  unmetEntranceExams,
} from './l1-rules.js';

/**
 * The deterministic verdict WF-02 reaches on the COMPILED blueprint against the PII-free profile snapshot frozen at
 * payment time (ENG-T5 4.1, TECH_CONSULT-9 M12). It reuses the rule functions of the L1 engine (`evaluateCandidate`), so
 * the hard exclusions can never drift from what matching promised, but it only sees what the snapshot carries: a derived
 * `is_minor`, never a date of birth. `PREDICTED_GRADES_NOT_ACCEPTED` IS evaluated (a university rule: the snapshot carries
 * the expected diploma month, the blueprint the programme's `predicted_grades_accepted`). `LANGUAGE_MISMATCH` and
 * `OVER_BUDGET` are not: they are the applicant's own preferences, which the buyer already chose by paying for the
 * programme, so they are never an eligibility fact of a compiled program. Whether a post-payment change in the programme's
 * language or tuition entitles the buyer to anything is a product/legal question (UPSTREAM), not a WF-02 rule.
 *
 * Pure: no clock (`asOfMs` is `order.created_at`), no I/O, no model.
 */
export interface EligibilityProfile {
  readonly diploma_status: string;
  readonly gpa_normalized_100: string;
  readonly prior_field_code: string;
  readonly target_degree: string;
  readonly exams: ReadonlyArray<{ readonly type: string; readonly status: 'OBTAINED' | 'PLANNED' }>;
  readonly is_minor: boolean;
  /** `YYYY-MM`; frozen only for an `IN_PROGRESS` diploma. Absent in a snapshot frozen before TECH_CONSULT-13: not checked. */
  readonly expected_diploma_month?: string | null;
}

/** The slice of the compiled blueprint the verdict reads (identical to what the `L4` / `L2` layers hold). */
export interface EligibilityNodes {
  readonly degree_level: string;
  readonly app_window_close_at: string;
  readonly min_gpa_100: number | null;
  readonly accepted_prior_fields: { readonly exact: readonly string[]; readonly adjacent: readonly string[] };
  readonly schooling_11yr_override: EquivalencyPolicy | null;
  readonly predicted_grades_accepted: boolean;
  readonly equivalency_policy: EquivalencyPolicy;
  readonly required_entrance_exams: ReadonlyArray<{
    readonly code: string;
    readonly mandatory: boolean;
    readonly satisfied_by: readonly string[];
    readonly stage: 'PRE_ADMISSION' | 'POST_ADMISSION';
  }>;
}

export type BlueprintVerdict =
  | { readonly verdict: 'INELIGIBLE'; readonly reasons: readonly ExclusionReason[] }
  | { readonly verdict: 'ELIGIBLE'; readonly conditions: readonly [] }
  | { readonly verdict: 'ELIGIBLE_WITH_CONDITIONS'; readonly conditions: readonly ReasonCode[] };

export function evaluateBlueprintEligibility(
  profile: EligibilityProfile,
  nodes: EligibilityNodes,
  asOfMs: number,
): BlueprintVerdict {
  const reasons: ExclusionReason[] = [];
  if (nodes.degree_level !== profile.target_degree) reasons.push('DEGREE_MISMATCH');
  if (deadlineTooClose(Date.parse(nodes.app_window_close_at), asOfMs)) reasons.push('DEADLINE_TOO_CLOSE');
  const policy = nodes.schooling_11yr_override ?? nodes.equivalency_policy;
  if (policy === 'NOT_ELIGIBLE') reasons.push('NOT_ELIGIBLE_EQUIVALENCY');
  const fit = priorFieldFit(nodes.accepted_prior_fields, profile.prior_field_code);
  if (fit === 'NONE') reasons.push('PRIOR_FIELD_MISMATCH');
  if (
    predictedGradesBlocked(
      profile.diploma_status,
      profile.expected_diploma_month,
      nodes.predicted_grades_accepted,
      Date.parse(nodes.app_window_close_at),
    )
  )
    reasons.push('PREDICTED_GRADES_NOT_ACCEPTED');
  if (gpaBelowHardMinimum(nodes.min_gpa_100, Number(profile.gpa_normalized_100)))
    reasons.push('GPA_BELOW_MIN');
  if (reasons.length > 0) return { verdict: 'INELIGIBLE', reasons };

  const conditions: ReasonCode[] = [];
  if (policy === 'FOUNDATION_REQUIRED' || policy === 'ONE_YEAR_UNI_REQUIRED')
    conditions.push('FOUNDATION_OR_1YR_REQUIRED');
  if (fit === 'ADJACENT') conditions.push('CURRICULUM_ECTS_CHECK');
  const obtained = new Set(profile.exams.filter((e) => e.status === 'OBTAINED').map((e) => e.type));
  if (unmetEntranceExams(nodes.required_entrance_exams, obtained).some((r) => r.stage === 'PRE_ADMISSION'))
    conditions.push('ENTRANCE_EXAM_OR_INTERVIEW_REQUIRED');
  return conditions.length === 0
    ? { verdict: 'ELIGIBLE', conditions: [] }
    : { verdict: 'ELIGIBLE_WITH_CONDITIONS', conditions };
}
