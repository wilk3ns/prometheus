import { ApplicantExam } from '@prometheus/contracts';
import type { DB } from '@prometheus/db';
import { z } from 'zod';
import type { Transaction } from 'kysely';
import { isMinor } from '../../identity/index.js';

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

/** The applicant's current snapshot, or `undefined` while the profile gate / the academic profile is incomplete. */
export async function readProfileSnapshotIn(
  trx: Transaction<DB>,
  applicantId: string,
  asOfUtc: Date,
): Promise<MatchedProfileSnapshot | undefined> {
  const a = await trx
    .selectFrom('identity.applicant as a')
    .innerJoin('intake.academic_profile as p', 'p.applicant_id', 'a.id')
    .select([
      'a.dob',
      'a.citizenship_country',
      'a.residence_country',
      'p.profile_version',
      'p.diploma_country',
      'p.diploma_type',
      'p.diploma_status',
      'p.years_of_schooling',
      'p.gpa_normalized_100',
      'p.math_grade_100',
      'p.prior_field_code',
      'p.prior_instruction_language',
      'p.target_degree',
      'p.exams_json',
    ])
    .where('a.id', '=', applicantId)
    .executeTakeFirst();
  if (a === undefined || a.dob === null || a.citizenship_country === null || a.residence_country === null)
    return undefined;
  return {
    profile_version: a.profile_version,
    citizenship_country: a.citizenship_country,
    residence_country: a.residence_country,
    diploma_country: a.diploma_country,
    diploma_type: a.diploma_type,
    diploma_status: a.diploma_status,
    years_of_schooling: a.years_of_schooling,
    gpa_normalized_100: String(a.gpa_normalized_100),
    math_grade_100: a.math_grade_100 === null ? null : String(a.math_grade_100),
    prior_field_code: a.prior_field_code,
    prior_instruction_language: a.prior_instruction_language,
    target_degree: a.target_degree,
    exams: projectExams(a.exams_json),
    is_minor: isMinor(a.dob, asOfUtc),
  };
}
