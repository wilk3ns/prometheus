import { ApplicantExam } from '@prometheus/contracts';
import { z } from 'zod';

/**
 * The PII-free profile snapshot frozen on `apps.application.matched_profile_snapshot_json` at payment time (ENG-T5
 * section 4.1, TECH_CONSULT-9 M4/M12): what the blueprint is evaluated against later, immune to post-payment profile
 * edits. It carries the DERIVED `is_minor` boolean and the `profile_version` it was taken at; never a date of birth, a
 * name, an email or a phone number.
 */
export interface MatchedProfileSnapshot {
  readonly profile_version: number;
  readonly citizenship_country: string;
  readonly residence_country: string;
  readonly diploma_country: string;
  readonly diploma_type: string;
  readonly diploma_status: string;
  readonly years_of_schooling: number;
  readonly gpa_normalized_100: string;
  readonly math_grade_100: string | null;
  readonly prior_field_code: string;
  readonly prior_instruction_language: string;
  readonly target_degree: string;
  readonly exams: readonly SnapshotExam[];
  readonly is_minor: boolean;
  /** `YYYY-MM` for an `IN_PROGRESS` diploma, else `null`. Absent on a snapshot frozen before TECH_CONSULT-13 (L-4): not checked then. */
  readonly expected_diploma_month?: string | null;
}

/** The only exam fields a matching rule reads (type, status, score, date); anything else an exam row carries is dropped. */
const SnapshotExamShape = z.object(ApplicantExam.shape); // non-strict: unknown keys are stripped, not rejected
export type SnapshotExam = z.infer<typeof SnapshotExamShape>;

/** M-5: projects the stored `exams_json` to the typed whitelist; a malformed entry is dropped (the snapshot stays PII-free). */
export function projectExams(raw: unknown): SnapshotExam[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((e: unknown) => {
    const r = SnapshotExamShape.safeParse(e);
    return r.success ? [r.data] : [];
  });
}
