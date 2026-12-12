import type { AdminRole, FeedbackSubjectType } from '@prometheus/contracts';

/**
 * What each role SEES of the Looking Glass (M7) and the Attention Observatory (M8): fixed in code, never in `ops.role_permission` (architect RBAC-CONFIGURABLE D3). The founder decides WHO
 * may call a route; this module decides WHAT the caller gets, so widening a capability can never widen a disclosure (ENG-T6 L183, Legal 5.5, docs/12). Pure.
 *
 *   FULL        raw rows, k >= 1 (SUPER_ADMIN and OPS_MANAGER, audited)
 *   K5          only the `*_k5` views: a cell with fewer than 5 contributors reports `suppressed` and carries no measure
 *   K5_NO_PII   K5 with no applicant id, no application id and no free text
 *
 * Every map is TOTAL over the five roles (a role added to `ADMIN_ROLES` does not compile until it has an entry), and the founder may grant any of these capabilities to any role
 * (ceiling ALL), so the least-privileged reading of every role is stated, not defaulted.
 */
export type Disclosure = 'FULL' | 'K5' | 'K5_NO_PII';

/** `GET /looking-glass/overview` (docs/08 L53: S, O full; W Wiki/Match anonymous; SS student-side and no parent pay; F aggregates only). */
export const LG_OVERVIEW_DISCLOSURE: Readonly<Record<AdminRole, Disclosure>> = {
  SUPER_ADMIN: 'FULL',
  OPS_MANAGER: 'FULL',
  WIKI_EDITOR: 'K5_NO_PII',
  STUDENT_SUPPORT: 'K5',
  FINANCE_ANALYST: 'K5_NO_PII',
};

/** `GET /observatory/{overview,waterfall,killers}` (the funnel and what is derived from it: no money). A Wiki editor who is granted the capability reads the least. */
export const OBS_CORE_DISCLOSURE: Readonly<Record<AdminRole, Disclosure>> = {
  SUPER_ADMIN: 'FULL',
  OPS_MANAGER: 'FULL',
  WIKI_EDITOR: 'K5_NO_PII',
  STUDENT_SUPPORT: 'K5',
  FINANCE_ANALYST: 'K5',
};

/** `GET /observatory/dual-buyer` (money by buyer): Finance reads K5, any other granted role reads K5_NO_PII. */
export const OBS_FINANCE_DISCLOSURE: Readonly<Record<AdminRole, Disclosure>> = {
  SUPER_ADMIN: 'FULL',
  OPS_MANAGER: 'FULL',
  WIKI_EDITOR: 'K5_NO_PII',
  STUDENT_SUPPORT: 'K5_NO_PII',
  FINANCE_ANALYST: 'K5',
};

/** FEEDBACK_SUBJECT_BY_ROLE (architect RBAC-MATRIX; docs/08 L53): which feedback subjects a role's overview covers. */
export const FEEDBACK_SUBJECTS_BY_ROLE: Readonly<Record<AdminRole, 'ALL' | readonly FeedbackSubjectType[]>> =
  {
    SUPER_ADMIN: 'ALL',
    OPS_MANAGER: 'ALL',
    FINANCE_ANALYST: 'ALL',
    WIKI_EDITOR: ['BLUEPRINT', 'MATCH_RESULT'],
    STUDENT_SUPPORT: [
      'COUNSELOR_REPLY',
      'DOC_VERDICT',
      'ESSAY_REVIEW',
      'BLUEPRINT',
      'MATCH_RESULT',
      'VOICE_INTAKE',
      'CHECKOUT',
    ],
  };
