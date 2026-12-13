import type { Database } from '@prometheus/db';
import { sql } from 'kysely';
import type {
  CountryRow,
  HousingRow,
  ProgramIndexRow,
  ProgramRow,
  PublicWikiReader,
  SpecRow,
  UniversityRow,
} from '../app/ports.js';

/**
 * `PublicWikiReader` over `app_core` (SELECT on `wiki.*` through `wiki_reader`). The SERVABLE rule lives in ONE SQL fragment per node kind and is the whole of this file's authority: a spec is
 * ACTIVE and neither it nor its university is QUARANTINED; a university is not QUARANTINED; a country rule is not QUARANTINED; housing and the city are optional and dropped when QUARANTINED.
 * Nothing here writes. Every statement is a parameterised template.
 */
const SERVABLE_SPEC = sql`s.wiki_status = 'ACTIVE' AND s.verification_depth <> 'QUARANTINED' AND u.verification_depth <> 'QUARANTINED'`;

const iso2 = (c: string): string => c.trim();

export class KyselyPublicWikiReader implements PublicWikiReader {
  constructor(private readonly db: Database) {}

  async countries(season: string | undefined): Promise<readonly CountryRow[]> {
    const rows = await sql<{
      country_iso2: string;
      admission_season: string;
      citations_json: unknown;
      verified_at: Date;
      universities_count: string;
      programs_count: string;
    }>`
      SELECT d.country_iso2, d.admission_season, d.citations_json, d.verified_at,
             (SELECT count(DISTINCT u.id) FROM wiki.program_season_spec s JOIN wiki.program p ON p.id = s.program_id
                JOIN wiki.university u ON u.id = p.university_id
               WHERE u.country_iso2 = d.country_iso2 AND s.admission_season = d.admission_season AND ${SERVABLE_SPEC}) AS universities_count,
             (SELECT count(DISTINCT p.id) FROM wiki.program_season_spec s JOIN wiki.program p ON p.id = s.program_id
                JOIN wiki.university u ON u.id = p.university_id
               WHERE u.country_iso2 = d.country_iso2 AND s.admission_season = d.admission_season AND ${SERVABLE_SPEC}) AS programs_count
        FROM wiki.destination_country_rule d
       WHERE d.verification_depth <> 'QUARANTINED' ${season === undefined ? sql`` : sql`AND d.admission_season = ${season}`}
       ORDER BY d.country_iso2, d.admission_season DESC`.execute(this.db);
    return rows.rows.map((r) => ({
      iso2: iso2(r.country_iso2),
      season: r.admission_season,
      citations: r.citations_json,
      verifiedAt: r.verified_at,
      universitiesCount: Number(r.universities_count),
      programsCount: Number(r.programs_count),
    }));
  }

  async universityCatalogue(): Promise<
    readonly { readonly id: string; readonly name: string; readonly countryIso2: string }[]
  > {
    const rows = await sql<{ id: string; name_en: string; country_iso2: string }>`
      SELECT u.id, u.name_en, u.country_iso2 FROM wiki.university u
       WHERE u.verification_depth <> 'QUARANTINED'
         AND EXISTS (SELECT 1 FROM wiki.program p JOIN wiki.program_season_spec s ON s.program_id = p.id
                      WHERE p.university_id = u.id AND s.wiki_status = 'ACTIVE' AND s.verification_depth <> 'QUARANTINED')
       ORDER BY u.id COLLATE "C"`.execute(this.db);
    return rows.rows.map((r) => ({ id: r.id, name: r.name_en, countryIso2: iso2(r.country_iso2) }));
  }

  async universities(ids: readonly string[]): Promise<readonly UniversityRow[]> {
    if (ids.length === 0) return [];
    const rows = await sql<{
      id: string;
      name_en: string;
      name_local: string | null;
      display_names_json: unknown;
      country_iso2: string;
      city_id: string;
      city_name_en: string | null;
      monthly_living_min_eur: number | null;
      monthly_living_max_eur: number | null;
      institution_type: string;
      official_domain: string;
      citations_json: unknown;
      verified_at: Date;
      programs_count: string;
    }>`
      SELECT u.id, u.name_en, u.name_local, u.display_names_json, u.country_iso2, u.city_id,
             c.city_name_en, c.monthly_living_min_eur, c.monthly_living_max_eur,
             u.institution_type, u.official_domain, u.citations_json, u.verified_at,
             (SELECT count(DISTINCT p.id) FROM wiki.program p JOIN wiki.program_season_spec s ON s.program_id = p.id
               WHERE p.university_id = u.id AND s.wiki_status = 'ACTIVE' AND s.verification_depth <> 'QUARANTINED') AS programs_count
        FROM wiki.university u
        LEFT JOIN wiki.city_profile c ON c.id = u.city_id AND c.verification_depth <> 'QUARANTINED'
       WHERE u.id = ANY (${[...ids]}::text[]) AND u.verification_depth <> 'QUARANTINED'
       ORDER BY u.id COLLATE "C"`.execute(this.db);
    return rows.rows.map((r) => ({
      id: r.id,
      nameEn: r.name_en,
      nameLocal: r.name_local,
      displayNames: r.display_names_json,
      countryIso2: iso2(r.country_iso2),
      cityId: r.city_id,
      cityName: r.city_name_en,
      cityLivingMinEur: r.monthly_living_min_eur,
      cityLivingMaxEur: r.monthly_living_max_eur,
      institutionType: r.institution_type,
      officialDomain: r.official_domain,
      citations: r.citations_json,
      verifiedAt: r.verified_at,
      programsCount: Number(r.programs_count),
    }));
  }

  async housing(universityId: string): Promise<readonly HousingRow[]> {
    const rows = await sql<{
      rates_season: string;
      official_info_url: string;
      monthly_min_eur: number | null;
      monthly_max_eur: number | null;
      total_places: number | null;
      citations_json: unknown;
      verified_at: Date;
    }>`
      SELECT rates_season, official_info_url, monthly_min_eur, monthly_max_eur, total_places, citations_json, verified_at
        FROM wiki.university_housing WHERE university_id = ${universityId} AND verification_depth <> 'QUARANTINED'
       ORDER BY rates_season DESC`.execute(this.db);
    return rows.rows.map((r) => ({
      ratesSeason: r.rates_season,
      officialInfoUrl: r.official_info_url,
      monthlyMinEur: r.monthly_min_eur,
      monthlyMaxEur: r.monthly_max_eur,
      totalPlaces: r.total_places,
      citations: r.citations_json,
      verifiedAt: r.verified_at,
    }));
  }

  async programsOf(universityId: string): Promise<readonly ProgramRow[]> {
    return this.programRows(sql`p.university_id = ${universityId}`);
  }

  async programCatalogue(): Promise<readonly string[]> {
    const rows = await sql<{ id: string }>`
      SELECT DISTINCT p.id COLLATE "C" AS id FROM wiki.program p JOIN wiki.program_season_spec s ON s.program_id = p.id
        JOIN wiki.university u ON u.id = p.university_id
       WHERE ${SERVABLE_SPEC} ORDER BY id`.execute(this.db);
    return rows.rows.map((r) => r.id);
  }

  async programIndex(): Promise<readonly ProgramIndexRow[]> {
    const rows = await sql<{ id: string; university_id: string; verified_at: Date }>`
      SELECT p.id, p.university_id, max(s.verified_at) AS verified_at
        FROM wiki.program p JOIN wiki.program_season_spec s ON s.program_id = p.id
        JOIN wiki.university u ON u.id = p.university_id
       WHERE ${SERVABLE_SPEC} GROUP BY p.id, p.university_id ORDER BY p.id COLLATE "C"`.execute(this.db);
    return rows.rows.map((r) => ({ id: r.id, universityId: r.university_id, verifiedAt: r.verified_at }));
  }

  async program(id: string): Promise<ProgramRow | undefined> {
    return (await this.programRows(sql`p.id = ${id}`))[0];
  }

  async specsOf(programId: string): Promise<readonly SpecRow[]> {
    const rows = await sql<{
      program_id: string;
      admission_season: string;
      tuition_annual_eur: number;
      scholarship_waiver_codes_json: unknown;
      min_english_requirements_json: unknown;
      required_entrance_exams_json: unknown;
      app_window_open_at: Date | null;
      app_window_close_at: Date;
      qualified_docs_deadline_at: Date | null;
      classes_start_date: string | null;
      official_portal_fee_eur_cents: string | null;
      verification_depth: string;
      citations_json: unknown;
      verified_at: Date;
    }>`
      SELECT s.program_id, s.admission_season, s.tuition_annual_eur, s.scholarship_waiver_codes_json, s.min_english_requirements_json,
             s.required_entrance_exams_json, s.app_window_open_at, s.app_window_close_at, s.qualified_docs_deadline_at,
             to_char(s.classes_start_date, 'YYYY-MM-DD') AS classes_start_date, s.official_portal_fee_eur_cents::text AS official_portal_fee_eur_cents,
             s.verification_depth, s.citations_json, s.verified_at
        FROM wiki.program_season_spec s JOIN wiki.program p ON p.id = s.program_id JOIN wiki.university u ON u.id = p.university_id
       WHERE s.program_id = ${programId} AND ${SERVABLE_SPEC}
       ORDER BY s.admission_season DESC`.execute(this.db);
    return rows.rows.map((r) => ({
      programId: r.program_id,
      season: r.admission_season,
      tuitionAnnualEur: r.tuition_annual_eur,
      scholarshipWaiverCodes: r.scholarship_waiver_codes_json,
      minEnglishRequirements: r.min_english_requirements_json,
      requiredEntranceExams: r.required_entrance_exams_json,
      appWindowOpenAt: r.app_window_open_at,
      appWindowCloseAt: r.app_window_close_at,
      qualifiedDocsDeadlineAt: r.qualified_docs_deadline_at,
      classesStartDate: r.classes_start_date,
      officialPortalFeeEurCents:
        r.official_portal_fee_eur_cents === null ? null : Number(r.official_portal_fee_eur_cents),
      verificationDepth: r.verification_depth,
      citations: r.citations_json,
      verifiedAt: r.verified_at,
    }));
  }

  /** Programs with at least one servable spec, selected by `where`. */
  private async programRows(where: ReturnType<typeof sql>): Promise<readonly ProgramRow[]> {
    const rows = await sql<{
      id: string;
      university_id: string;
      name_en: string;
      name_local: string | null;
      degree_level: string;
      field_code: string;
      instruction_language: string;
      duration_semesters: number;
      ects_total: number | null;
      official_program_url: string;
    }>`
      SELECT p.id, p.university_id, p.name_en, p.name_local, p.degree_level, p.field_code, p.instruction_language,
             p.duration_semesters, p.ects_total, p.official_program_url
        FROM wiki.program p JOIN wiki.university u ON u.id = p.university_id
       WHERE ${where} AND u.verification_depth <> 'QUARANTINED'
         AND EXISTS (SELECT 1 FROM wiki.program_season_spec s WHERE s.program_id = p.id AND s.wiki_status = 'ACTIVE'
                      AND s.verification_depth <> 'QUARANTINED')
       ORDER BY p.id COLLATE "C"`.execute(this.db);
    return rows.rows.map((r) => ({
      id: r.id,
      universityId: r.university_id,
      nameEn: r.name_en,
      nameLocal: r.name_local,
      degreeLevel: r.degree_level,
      fieldCode: r.field_code,
      instructionLanguage: r.instruction_language.trim(),
      durationSemesters: r.duration_semesters,
      ectsTotal: r.ects_total,
      officialProgramUrl: r.official_program_url,
    }));
  }
}
