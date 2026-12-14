import { MatchProfileSummary, type FitTier, type ProgramMatch } from '@prometheus/contracts';
import type { Database, DB } from '@prometheus/db';
import type { IdGen } from '@prometheus/kernel';
import { sql, type Transaction } from 'kysely';
import type { MatchListFilter, PersistedMatchView, PersistedMatchesPort } from '../app/persisted-matches.js';
import { toEligibilityRow } from '../app/persisted-matches.js';

/**
 * Persisted student matches (`matching.eligibility_match`, ENG-T3 §5). Rows are written inside the intake
 * completion transaction (`insertEligibilityMatches`), read joined with the SELECT-only wiki tables, and only
 * `is_shortlisted` is ever updated. Every query is scoped by `applicant_id` (ADR-026).
 */
export async function insertEligibilityMatches(
  trx: Transaction<DB>,
  ids: IdGen,
  args: {
    readonly applicantId: string;
    readonly profileVersion: number;
    readonly matches: readonly ProgramMatch[];
  },
): Promise<number> {
  if (args.matches.length === 0) return 0;
  await trx
    .insertInto('matching.eligibility_match')
    .values(
      args.matches.map((m) => {
        const row = toEligibilityRow(m);
        return {
          id: ids.next(),
          applicant_id: args.applicantId,
          program_season_spec_id: m.specId,
          profile_version: args.profileVersion,
          fit_tier: m.fitTier,
          match_score: row.matchScore,
          l3_boost: row.l3Boost,
          reasons_json: JSON.stringify(row.reasons),
          action_flags_json: JSON.stringify(row.actionFlags),
        };
      }),
    )
    .execute();
  return args.matches.length;
}

/**
 * ENG-T7 M-Q: a payment commits the programmes of its order out of the applicant's shortlist, in the payment's own transaction (every profile version of the match: a later re-match
 * is a new row and is not touched here, the read model hides the star of a purchased programme either way).
 */
export async function clearShortlistedIn(
  trx: Transaction<DB>,
  applicantId: string,
  programs: readonly { readonly programId: string; readonly admissionSeason: string }[],
): Promise<void> {
  for (const p of programs) {
    await sql`UPDATE matching.eligibility_match m SET is_shortlisted = false
               WHERE m.applicant_id = ${applicantId}::uuid AND m.is_shortlisted
                 AND m.program_season_spec_id IN (
                   SELECT s.id FROM wiki.program_season_spec s
                    WHERE s.program_id = ${p.programId} AND s.admission_season = ${p.admissionSeason})`.execute(
      trx,
    );
  }
}

export class KyselyPersistedMatches implements PersistedMatchesPort {
  constructor(private readonly db: Database) {}

  async latestProfileVersion(applicantId: string): Promise<number | undefined> {
    const r = await this.db
      .selectFrom('intake.academic_profile')
      .select('profile_version')
      .where('applicant_id', '=', applicantId)
      .executeTakeFirst();
    return r?.profile_version;
  }

  async list(
    applicantId: string,
    profileVersion: number,
    filter: MatchListFilter,
  ): Promise<PersistedMatchView[]> {
    let q = this.db
      .selectFrom('matching.eligibility_match as m')
      .innerJoin('wiki.program_season_spec as s', 's.id', 'm.program_season_spec_id')
      .innerJoin('wiki.program as p', 'p.id', 's.program_id')
      .innerJoin('wiki.university as u', 'u.id', 'p.university_id')
      .leftJoin('wiki.city_profile as c', 'c.id', 'u.city_id')
      .select([
        'm.id',
        'm.fit_tier',
        'm.match_score',
        'm.l3_boost',
        'm.reasons_json',
        'm.action_flags_json',
        'm.is_shortlisted',
        'm.profile_version',
        'p.id as program_id',
        'p.name_en as program_name_en',
        'p.degree_level',
        'p.instruction_language',
        'u.id as university_id',
        'u.name_en as university_name_en',
        'u.country_iso2',
        'u.pricing_tier_code',
        'c.city_name_en',
        's.admission_season',
        's.tuition_annual_eur',
        's.app_window_close_at',
      ])
      .where('m.applicant_id', '=', applicantId)
      .where('m.profile_version', '=', profileVersion)
      // MEDIUM-6: a programme that left the matchable set (archived, closed, quarantined) is never served
      .where('s.wiki_status', '=', 'ACTIVE')
      .where('s.verification_depth', 'in', ['BASELINE', 'DEEP_VERIFIED'])
      .where('u.verification_depth', '<>', 'QUARANTINED');
    if (filter.fitTier !== undefined) q = q.where('m.fit_tier', '=', filter.fitTier);
    if (filter.country !== undefined) q = q.where('u.country_iso2', '=', filter.country);
    if (filter.shortlistedOnly) q = q.where('m.is_shortlisted', '=', true);
    const rows = await q
      .orderBy(sql`CASE m.fit_tier WHEN 'ELIGIBLE_NOW' THEN 0 WHEN 'CONDITIONAL' THEN 1 ELSE 2 END`)
      .orderBy('m.match_score', 'desc')
      .orderBy('p.id')
      .execute();
    return rows.map((r) => ({
      matchId: r.id,
      fitTier: r.fit_tier as FitTier,
      matchScore: r.match_score,
      l3Boost: r.l3_boost,
      reasons: r.reasons_json,
      actionFlags: r.action_flags_json,
      isShortlisted: r.is_shortlisted,
      profileVersion: r.profile_version,
      programId: r.program_id,
      programNameEn: r.program_name_en,
      degreeLevel: r.degree_level,
      instructionLanguage: r.instruction_language,
      universityId: r.university_id,
      universityNameEn: r.university_name_en,
      countryIso2: r.country_iso2,
      cityNameEn: r.city_name_en,
      pricingTierCode: r.pricing_tier_code,
      admissionSeason: r.admission_season,
      tuitionAnnualEur: r.tuition_annual_eur,
      appWindowCloseAt: r.app_window_close_at.toISOString(),
    }));
  }

  async profileSummary(applicantId: string): Promise<MatchProfileSummary | undefined> {
    const r = await this.db
      .selectFrom('intake.academic_profile')
      .select([
        'profile_version',
        'diploma_type',
        'years_of_schooling',
        'diploma_status',
        'expected_diploma_month',
        'gpa_normalized_100',
        'target_degree',
        'target_season',
        'target_fields_json',
        'preferred_countries_json',
        'instruction_languages_json',
        'annual_budget_eur',
        'open_to_scholarships',
        'exams_json',
        'unstructured_preferences_json',
      ])
      .where('applicant_id', '=', applicantId)
      .executeTakeFirst();
    if (r === undefined) return undefined;
    // every column is read through the contract, so a stored value outside it never reaches the wire
    return MatchProfileSummary.parse({
      profile_version: r.profile_version,
      diploma_type: r.diploma_type,
      years_of_schooling: r.years_of_schooling,
      diploma_status: r.diploma_status,
      expected_diploma_month: r.expected_diploma_month,
      gpa_normalized_100: Number(r.gpa_normalized_100),
      target_degree: r.target_degree,
      target_season: r.target_season,
      target_fields: r.target_fields_json,
      preferred_countries: r.preferred_countries_json,
      instruction_languages: r.instruction_languages_json,
      annual_budget_eur: r.annual_budget_eur,
      open_to_scholarships: r.open_to_scholarships,
      exams: r.exams_json,
      unstructured_preferences: r.unstructured_preferences_json,
    });
  }

  async programOf(
    applicantId: string,
    matchId: string,
  ): Promise<{ programId: string; admissionSeason: string } | undefined> {
    const r = await this.db
      .selectFrom('matching.eligibility_match as m')
      .innerJoin('wiki.program_season_spec as s', 's.id', 'm.program_season_spec_id')
      .select(['s.program_id', 's.admission_season'])
      .where('m.id', '=', matchId)
      .where('m.applicant_id', '=', applicantId)
      .executeTakeFirst();
    return r === undefined ? undefined : { programId: r.program_id, admissionSeason: r.admission_season };
  }

  async setShortlisted(applicantId: string, matchId: string, on: boolean): Promise<boolean> {
    // MEDIUM-6: only a match whose programme is still matchable can be shortlisted
    const { rows } = await sql<{ id: string }>`
      UPDATE matching.eligibility_match m
         SET is_shortlisted = ${on}
       WHERE m.id = ${matchId}::uuid
         AND m.applicant_id = ${applicantId}::uuid
         AND EXISTS (
           SELECT 1
             FROM wiki.program_season_spec s
             JOIN wiki.program p ON p.id = s.program_id
             JOIN wiki.university u ON u.id = p.university_id
            WHERE s.id = m.program_season_spec_id
              AND s.wiki_status = 'ACTIVE'
              AND s.verification_depth IN ('BASELINE', 'DEEP_VERIFIED')
              AND u.verification_depth <> 'QUARANTINED')
      RETURNING m.id`.execute(this.db);
    return rows.length === 1;
  }
}
