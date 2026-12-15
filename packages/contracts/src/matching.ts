import { z } from 'zod';
import { type PublicCitation, PublicProgramSeason } from './public-wiki.js';
import { AdmissionSeason, DegreeLevel, DiplomaType, ExamType, Iso2, IsoDate } from './wiki.js';

/** ENG-T2 §5.1 applicant input to the $0 deterministic matcher. */
export const ApplicantExam = z.strictObject({
  type: ExamType,
  status: z.enum(['OBTAINED', 'PLANNED']),
  score: z.number().min(0),
  examDate: IsoDate.optional(),
});
export type ApplicantExam = z.infer<typeof ApplicantExam>;

export const ApplicantMatchInput = z
  .strictObject({
    dob: IsoDate,
    citizenshipCountry: Iso2,
    residenceCountry: Iso2,
    diplomaCountry: Iso2,
    diplomaType: DiplomaType,
    yearsOfSchooling: z.int().min(1).max(25),
    diplomaStatus: z.enum(['ISSUED', 'IN_PROGRESS']),
    expectedDiplomaMonth: z
      .string()
      .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
      .optional(),
    priorInstructionLanguage: z.enum(['az', 'ru', 'en', 'tr']),
    priorEmiPct: z.number().min(0).max(100),
    priorFieldCode: z.string().min(1).max(64),
    gpaNormalized100: z.number().min(0).max(100),
    mathGrade100: z.number().min(0).max(100).optional(),
    targetDegree: DegreeLevel,
    targetSeason: AdmissionSeason,
    targetFields: z.array(z.string().min(1).max(200)).max(20),
    preferredCountries: z.array(Iso2).max(10),
    instructionLanguages: z.array(z.string().regex(/^[a-z]{2}$/)).min(1),
    annualBudgetEur: z.number().min(0),
    openToScholarships: z.boolean(),
    householdIncomeUnder25kEur: z.enum(['YES', 'NO', 'UNKNOWN']),
    monthlyLivingBudgetEur: z.number().min(0).optional(),
    exams: z.array(ApplicantExam).max(20),
    unstructuredPreferences: z.array(z.string().min(1).max(500)).max(10).optional(),
  })
  .refine((v) => v.diplomaStatus !== 'IN_PROGRESS' || v.expectedDiplomaMonth !== undefined, {
    message: 'expectedDiplomaMonth is required when diplomaStatus = IN_PROGRESS',
    path: ['expectedDiplomaMonth'],
  });
export type ApplicantMatchInput = z.infer<typeof ApplicantMatchInput>;

export const FitTier = z.enum(['ELIGIBLE_NOW', 'CONDITIONAL', 'REACH']);
export type FitTier = z.infer<typeof FitTier>;

/** Why a program was dropped by an L1 hard exclusion. */
export const ExclusionReason = z.enum([
  'DEGREE_MISMATCH',
  'LANGUAGE_MISMATCH',
  'DEADLINE_TOO_CLOSE',
  'ORIGIN_RULE_UNVERIFIED',
  'NOT_ELIGIBLE_EQUIVALENCY',
  'PRIOR_FIELD_MISMATCH',
  'PREDICTED_GRADES_NOT_ACCEPTED',
  'GPA_BELOW_MIN',
  'OVER_BUDGET',
]);
export type ExclusionReason = z.infer<typeof ExclusionReason>;

/** Reason codes / action flags attached to a match (ENG-T2 §5.2). */
export const ReasonCode = z.enum([
  'FOUNDATION_OR_1YR_REQUIRED',
  'NATIONAL_RECOGNITION_REQUIRED',
  'CALENDAR_CRUNCH_WARNING',
  'CURRICULUM_ECTS_CHECK',
  'SYLLABUS_CHECK_AT_STAGE_5',
  'EXEMPT_VIA_EMI',
  'MISSING_ENGLISH_B2_CERT',
  'ENTRANCE_EXAM_OR_INTERVIEW_REQUIRED',
  'SCHOLARSHIP_DEPENDENT',
  'BUDGET_STRETCH',
  'GPA_STRETCH',
  'MINOR_UNDER_18_CONSENTS',
  /** MEDIUM-4: a consent source (the city layer) is missing or QUARANTINED: the consent list is incomplete. */
  'MINOR_CONSENTS_UNVERIFIED',
  'MINOR_AGE_VERIFY_ACADEMIC_CALENDAR',
  'RU_SECTOR_TRANSLATION_EXEMPT',
  'BANK_TRANSFER_ONLY',
  'LIVING_BUDGET_WARNING',
]);
export type ReasonCode = z.infer<typeof ReasonCode>;

export const MatchFlag = z.strictObject({
  code: ReasonCode,
  /** CONDITIONAL / REACH downgrade the tier; INFO never does. */
  effect: z.enum(['CONDITIONAL', 'REACH', 'INFO']),
  /** Codes the flag refers to (scholarship codes, consent codes, exam codes...). */
  refs: z.array(z.string()),
});
export type MatchFlag = z.infer<typeof MatchFlag>;

export const ProgramMatch = z.strictObject({
  programId: z.string(),
  specId: z.uuid(),
  universityId: z.string(),
  countryIso2: z.string(),
  fitTier: FitTier,
  flags: z.array(MatchFlag),
  tuitionAnnualEur: z.int(),
  /** L2 field similarity 0..100 (pgvector cosine or pg_trgm). */
  fieldScore: z.number().min(0).max(100),
  /** L3 soft boost 0..10 (0 when L3 did not run). */
  softBoost: z.number().min(0).max(10),
  similarityMethod: z.enum(['PGVECTOR', 'PG_TRGM', 'NONE']),
});
export type ProgramMatch = z.infer<typeof ProgramMatch>;

export const ExcludedProgram = z.strictObject({
  programId: z.string(),
  reasons: z.array(ExclusionReason).min(1),
});
export type ExcludedProgram = z.infer<typeof ExcludedProgram>;

export const MatchResult = z.strictObject({
  asOf: z.iso.datetime(),
  matches: z.array(ProgramMatch),
  excluded: z.array(ExcludedProgram),
  l3Applied: z.boolean(),
  llmCostUsd: z.number().min(0),
});
export type MatchResult = z.infer<typeof MatchResult>;

/**
 * ENG-T7 M-Q: what `GET /api/v1/matches` answers per programme. `purchase_state` says whether the applicant already has the programme + season in an open order (`IN_OPEN_ORDER`, with that order's id: a
 * new cart replaces it) or in a paid one (`PURCHASED`); a purchased programme is never `cart_eligible` and never `is_shortlisted` (the server clears the star when the payment commits, and refuses to set it
 * again with 409 `PROGRAM_ALREADY_PURCHASED`).
 */
export const PURCHASE_STATES = ['NONE', 'IN_OPEN_ORDER', 'PURCHASED'] as const;
export const PurchaseState = z.enum(PURCHASE_STATES);
export type PurchaseState = z.infer<typeof PurchaseState>;

export const PersistedMatch = z.strictObject({
  match_id: z.uuid(),
  fit_tier: FitTier,
  match_score: z.int(),
  l3_boost: z.int(),
  reasons: z.array(MatchFlag),
  action_flags: z.array(MatchFlag),
  is_shortlisted: z.boolean(),
  program_id: z.string(),
  program_name_en: z.string(),
  degree_level: z.string(),
  instruction_language: z.string(),
  university_id: z.string(),
  university_name_en: z.string(),
  country_iso2: z.string(),
  city_name_en: z.string().nullable(),
  pricing_tier_code: z.string(),
  admission_season: z.string(),
  tuition_annual_eur: z.int(),
  app_window_close_at: z.iso.datetime(),
  purchase_state: PurchaseState,
  purchase_order_id: z.uuid().nullable(),
  cart_eligible: z.boolean(),
  /** ENG-T7 M-0.G2: the catalogue tier's LIST price of one application, EUR cents, from the price set in force (null only for a tier this build does not price). A discount (bundle, campaign) is the cart quote's line, never this field. */
  unit_list_price_eur_cents: z.int().nullable(),
  /** ENG-T7 M-0.G2: `DEADLINE_BUFFER` when the programme closes within 72 h (the cart refuses it as OUT_OF_CATALOG-adjacent `DEADLINE_BUFFER`); null when checkout is open for it. */
  checkout_lock: z.enum(['DEADLINE_BUFFER']).nullable(),
});
export type PersistedMatch = z.infer<typeof PersistedMatch>;

/** `app_window_close_at` must be more than 72 h away for a programme to be bought (ENG-T4 §3.1 DEADLINE_BUFFER); the one definition the cart refusal and the match list's `checkout_lock` share. */
export const DEADLINE_BUFFER_MS = 72 * 3_600_000;

/** `DEADLINE_BUFFER` when the window closes within the buffer (or has closed), else null. */
export function checkoutLockOf(appWindowCloseAt: Date, nowUtc: Date): 'DEADLINE_BUFFER' | null {
  return appWindowCloseAt.getTime() > nowUtc.getTime() + DEADLINE_BUFFER_MS ? null : 'DEADLINE_BUFFER';
}

export const PersistedMatchesResponse = z.strictObject({
  profile_version: z.int(),
  matches: z.array(PersistedMatch),
});
export type PersistedMatchesResponse = z.infer<typeof PersistedMatchesResponse>;

/**
 * ENG-T7 M-0.G2 `GET /api/v1/matches/:id` (owner only; a foreign or unknown id is 404): the sources behind one match. The programme and the season are the PUBLIC wiki's allow-listed view (official
 * https URLs, the season spec, citations as field_path + official source_url + retrieved_at; never a quote, a snapshot id or a score).
 */
export const MatchDetailResponse = z.strictObject({
  match_id: z.uuid(),
  program: z.strictObject({
    key: z.string(),
    name_en: z.string(),
    official_program_url: z.url({ protocol: /^https$/ }),
  }),
  university: z.strictObject({
    key: z.string(),
    name_en: z.string(),
    official_domain: z.string(),
  }),
  season: PublicProgramSeason,
});
export type MatchDetailResponse = z.infer<typeof MatchDetailResponse>;
export type MatchCitation = PublicCitation;

/**
 * ENG-T7 M-0.G2 `GET /api/v1/matches/profile-summary` (owner only): what the matches strip shows of the applicant's own confirmed profile. No date of birth, no household income, no identity: the
 * fields the strip needs, as the confirmed profile stores them. `unstructured_preferences` is the applicant's own free text.
 */
export const MatchProfileSummary = z.strictObject({
  profile_version: z.int(),
  diploma_type: DiplomaType,
  years_of_schooling: z.int(),
  diploma_status: z.enum(['ISSUED', 'IN_PROGRESS']),
  expected_diploma_month: z.string().nullable(),
  gpa_normalized_100: z.number(),
  target_degree: DegreeLevel,
  target_season: z.string(),
  target_fields: z.array(z.string()),
  preferred_countries: z.array(z.string()),
  instruction_languages: z.array(z.string()),
  annual_budget_eur: z.int(),
  open_to_scholarships: z.boolean(),
  exams: z.array(ApplicantExam),
  unstructured_preferences: z.array(z.string()),
});
export type MatchProfileSummary = z.infer<typeof MatchProfileSummary>;
