import {
  ApplicantMatchInput,
  MANDATORY_SLOTS,
  SLOT_SCHEMAS,
  SlotPatch,
  type SlotKey,
} from '@prometheus/contracts';

/**
 * Slot catalog rules (ENG-T3 §4.3), pure:
 *  - model / vendor patches are untrusted: each is re-validated against the slot catalog, invalid ones dropped;
 *  - completeness is deterministic over the mandatory matching slots (+ `expected_diploma_month` when
 *    `diploma_status = IN_PROGRESS`);
 *  - a complete slot set maps 1:1 onto `intake.academic_profile` and the $0 matcher's `ApplicantMatchInput`.
 */
export type SlotMap = Partial<Record<SlotKey, unknown>>;

export interface PatchValidation {
  readonly valid: ReadonlyArray<{ readonly key: SlotKey; readonly value: unknown }>;
  readonly rejected: ReadonlyArray<{ readonly key: string; readonly reason: string }>;
}

export function validatePatches(
  raw: ReadonlyArray<{ readonly key: string; readonly value: unknown }>,
): PatchValidation {
  const valid: Array<{ key: SlotKey; value: unknown }> = [];
  const rejected: Array<{ key: string; reason: string }> = [];
  for (const p of raw) {
    const parsed = SlotPatch.safeParse(p);
    if (parsed.success) valid.push(parsed.data);
    else rejected.push({ key: p.key.slice(0, 64), reason: parsed.error.issues[0]?.message ?? 'invalid' });
  }
  return { valid, rejected };
}

export function mandatorySlotsFor(slots: SlotMap): SlotKey[] {
  return slots.diploma_status === 'IN_PROGRESS'
    ? [...MANDATORY_SLOTS, 'expected_diploma_month']
    : [...MANDATORY_SLOTS];
}

export interface Completeness {
  readonly pct: number;
  readonly missing: readonly SlotKey[];
}

export function completeness(slots: SlotMap): Completeness {
  const mandatory = mandatorySlotsFor(slots);
  const missing = mandatory.filter(
    (k) => slots[k] === undefined || !SLOT_SCHEMAS[k].safeParse(slots[k]).success,
  );
  return { pct: Math.floor(((mandatory.length - missing.length) / mandatory.length) * 100), missing };
}

/** The `intake.academic_profile` values (typed) of a complete slot set. */
export interface AcademicProfileValues {
  readonly diplomaCountry: string;
  readonly diplomaType: ApplicantMatchInput['diplomaType'];
  readonly yearsOfSchooling: number;
  readonly diplomaStatus: 'ISSUED' | 'IN_PROGRESS';
  readonly expectedDiplomaMonth: string | null;
  readonly priorInstructionLanguage: 'az' | 'ru' | 'en' | 'tr';
  readonly priorEmiPct: number;
  readonly priorFieldCode: string;
  readonly gpaNormalized100: number;
  readonly mathGrade100: number | null;
  readonly targetDegree: 'BACHELOR' | 'MASTER';
  readonly targetSeason: string;
  readonly targetFields: readonly string[];
  readonly preferredCountries: readonly string[];
  readonly instructionLanguages: readonly string[];
  readonly annualBudgetEur: number;
  readonly openToScholarships: boolean;
  readonly householdIncomeUnder25kEur: 'YES' | 'NO' | 'UNKNOWN';
  readonly monthlyLivingBudgetEur: number | null;
  readonly exams: ApplicantMatchInput['exams'];
  readonly unstructuredPreferences: readonly string[];
}

function get<K extends SlotKey>(slots: SlotMap, key: K) {
  const parsed = SLOT_SCHEMAS[key].safeParse(slots[key]);
  return parsed.success ? (parsed.data as (typeof SLOT_SCHEMAS)[K]['_output']) : undefined;
}

function need<K extends SlotKey>(slots: SlotMap, key: K) {
  const v = get(slots, key);
  if (v === undefined) throw new RangeError(`slot ${key} is missing or invalid`);
  return v;
}

/** @throws RangeError when a mandatory slot is missing (callers check `completeness` first). */
export function toAcademicProfile(slots: SlotMap): AcademicProfileValues {
  const status = need(slots, 'diploma_status');
  return {
    diplomaCountry: need(slots, 'diploma_country'),
    diplomaType: need(slots, 'diploma_type'),
    yearsOfSchooling: need(slots, 'years_of_schooling'),
    diplomaStatus: status,
    expectedDiplomaMonth: status === 'IN_PROGRESS' ? need(slots, 'expected_diploma_month') : null,
    priorInstructionLanguage: need(slots, 'prior_instruction_language'),
    priorEmiPct: need(slots, 'prior_emi_pct'),
    priorFieldCode: need(slots, 'prior_field_code'),
    gpaNormalized100: need(slots, 'gpa_normalized_100'),
    mathGrade100: get(slots, 'math_grade_100') ?? null,
    targetDegree: need(slots, 'target_degree'),
    targetSeason: need(slots, 'target_season'),
    targetFields: need(slots, 'target_fields'),
    preferredCountries: need(slots, 'preferred_countries'),
    instructionLanguages: get(slots, 'instruction_languages') ?? ['en'],
    annualBudgetEur: need(slots, 'annual_budget_eur'),
    openToScholarships: need(slots, 'open_to_scholarships'),
    householdIncomeUnder25kEur: need(slots, 'household_income_under_25k_eur'),
    monthlyLivingBudgetEur: get(slots, 'monthly_living_budget_eur') ?? null,
    exams: get(slots, 'exams') ?? [],
    unstructuredPreferences: get(slots, 'unstructured_preferences') ?? [],
  };
}

export interface ApplicantIdentityFacts {
  readonly dob: string;
  readonly citizenshipCountry: string;
  readonly residenceCountry: string;
}

export function toMatchInput(
  profile: AcademicProfileValues,
  who: ApplicantIdentityFacts,
): ApplicantMatchInput {
  return ApplicantMatchInput.parse({
    dob: who.dob,
    citizenshipCountry: who.citizenshipCountry,
    residenceCountry: who.residenceCountry,
    diplomaCountry: profile.diplomaCountry,
    diplomaType: profile.diplomaType,
    yearsOfSchooling: profile.yearsOfSchooling,
    diplomaStatus: profile.diplomaStatus,
    ...(profile.expectedDiplomaMonth === null ? {} : { expectedDiplomaMonth: profile.expectedDiplomaMonth }),
    priorInstructionLanguage: profile.priorInstructionLanguage,
    priorEmiPct: profile.priorEmiPct,
    priorFieldCode: profile.priorFieldCode,
    gpaNormalized100: profile.gpaNormalized100,
    ...(profile.mathGrade100 === null ? {} : { mathGrade100: profile.mathGrade100 }),
    targetDegree: profile.targetDegree,
    targetSeason: profile.targetSeason,
    targetFields: [...profile.targetFields],
    preferredCountries: [...profile.preferredCountries],
    instructionLanguages: [...profile.instructionLanguages],
    annualBudgetEur: profile.annualBudgetEur,
    openToScholarships: profile.openToScholarships,
    householdIncomeUnder25kEur: profile.householdIncomeUnder25kEur,
    ...(profile.monthlyLivingBudgetEur === null
      ? {}
      : { monthlyLivingBudgetEur: profile.monthlyLivingBudgetEur }),
    exams: [...profile.exams],
    ...(profile.unstructuredPreferences.length === 0
      ? {}
      : { unstructuredPreferences: [...profile.unstructuredPreferences] }),
  });
}

/** Compact description of the slot catalog for prompts (keys + value formats only; no applicant data). */
export const SLOT_CATALOG_PROMPT =
  'diploma_country (ISO-2), diploma_type (CIS_11YR_ATTESTAT|BACHELOR_DEGREE|UNI_1YR_COMPLETED|IB|A_LEVEL), ' +
  'years_of_schooling (int 9-20), diploma_status (ISSUED|IN_PROGRESS), expected_diploma_month (YYYY-MM), ' +
  'prior_instruction_language (az|ru|en|tr), prior_emi_pct (int 0-100), prior_field_code (UPPER_SNAKE code), ' +
  'gpa_normalized_100 (0-100), math_grade_100 (0-100), target_degree (BACHELOR|MASTER), target_season ' +
  '(YYYY-FALL|YYYY-SPRING), target_fields (string[]), preferred_countries (ISO-2[]), instruction_languages ' +
  '(ISO-639-1[]), annual_budget_eur (int), open_to_scholarships (boolean), household_income_under_25k_eur ' +
  '(YES|NO|UNKNOWN), monthly_living_budget_eur (int), exams ([{type,status,score}]), unstructured_preferences ' +
  '(string[])';
