import type { DB } from '@prometheus/db';
import type { Transaction } from 'kysely';
import { isMinor } from '../../identity/index.js';
import { projectExams, type MatchedProfileSnapshot } from '../domain/profile-snapshot.js';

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
      'p.expected_diploma_month',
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
    expected_diploma_month: a.diploma_status === 'IN_PROGRESS' ? a.expected_diploma_month : null,
  };
}
