import type { Database } from '@prometheus/db';
import { runTx } from '@prometheus/db';
import { sql } from 'kysely';
import type { CounselorFactsPort } from '../app/ports.js';
import type {
  AccountFacts,
  ApplicationFact,
  ChecklistFact,
  ChecklistState,
} from '../domain/account-facts.js';
import type { ProgramContext } from '../domain/cards.js';
import { officialDate } from '../domain/official-time.js';

const LANGUAGES: ReadonlySet<string> = new Set(['az', 'ru', 'en']);
const STATES: ReadonlySet<string> = new Set(['MISSING', 'NEEDS_REVISION', 'VALIDATED', 'WAIVED']);
const PHASES: ReadonlySet<string> = new Set(['SUBMISSION', 'POST_ADMISSION', 'ON_ARRIVAL']);

/**
 * The read-only tools `get_applicant_overview` and `get_my_applications_and_checklist`, plus the programme lookup the card selector needs.
 * Every method takes the applicant id of the AUTHENTICATED principal and nothing else: there is no query that takes an id from a body, a
 * model or a card. Reads only; this adapter imports no writer.
 */
export class KyselyCounselorFacts implements CounselorFactsPort {
  constructor(private readonly db: Database) {}

  async accountFacts(applicantId: string): Promise<AccountFacts> {
    const a = (
      await sql<{
        status: string;
        citizenship_country: string | null;
        residence_country: string | null;
        preferred_language: string;
      }>`SELECT status, citizenship_country, residence_country, preferred_language
           FROM identity.applicant WHERE id = ${applicantId}::uuid`.execute(this.db)
    ).rows[0];
    if (a === undefined) throw new Error('counselor facts: the principal has no applicant row');
    const language = a.preferred_language.trim();
    const apps = await sql<{
      id: string;
      program_id: string;
      admission_season: string;
      status: string;
      official_deadline_at: Date | null;
    }>`SELECT id, program_id, admission_season, status, official_deadline_at FROM apps.application
        WHERE applicant_id = ${applicantId}::uuid AND closed_at IS NULL
        ORDER BY created_at DESC LIMIT 5`.execute(this.db);
    const countries = await this.countriesOfPrograms(apps.rows.map((r) => r.program_id));
    const applications: ApplicationFact[] = [];
    for (const app of apps.rows) {
      const country = countries.get(app.program_id) ?? null;
      const items = await sql<{
        requirement_code: string;
        is_mandatory: boolean;
        status: string;
        phase: string;
        due_at: Date | null;
        waiver_reason: string | null;
      }>`SELECT requirement_code, is_mandatory, status, phase, due_at, waiver_reason FROM apps.checklist_item
          WHERE application_id = ${app.id}::uuid ORDER BY phase, requirement_code LIMIT 40`.execute(this.db);
      const checklist: ChecklistFact[] = items.rows.flatMap((i) =>
        STATES.has(i.status) && PHASES.has(i.phase)
          ? [
              {
                requirementCode: i.requirement_code,
                mandatory: i.is_mandatory,
                status: i.status as ChecklistState,
                phase: i.phase as ChecklistFact['phase'],
                dueDate: officialDate(i.due_at, country),
                waiverReason: i.waiver_reason,
              },
            ]
          : [],
      );
      applications.push({
        programId: app.program_id,
        admissionSeason: app.admission_season,
        status: app.status,
        officialDeadlineDate: officialDate(app.official_deadline_at, country),
        checklist,
      });
    }
    return {
      overview: {
        status: a.status,
        citizenshipCountry: a.citizenship_country,
        residenceCountry: a.residence_country,
        language: LANGUAGES.has(language) ? (language as 'az' | 'ru' | 'en') : 'az',
      },
      applications,
    };
  }

  /** The country of the university of each programme (the zone its deadlines are read in), through the read-only Wiki role. */
  private async countriesOfPrograms(programIds: readonly string[]): Promise<ReadonlyMap<string, string>> {
    const ids = [...new Set(programIds)];
    if (ids.length === 0) return new Map();
    const rows = await runTx(this.db, 'DEFAULT', async (trx) => {
      await sql`SET LOCAL ROLE wiki_reader`.execute(trx);
      return (
        await sql<{ id: string; country: string }>`
          SELECT p.id, u.country_iso2::text AS country
            FROM wiki.program p JOIN wiki.university u ON u.id = p.university_id
           WHERE p.id = ANY(${ids}::text[])`.execute(trx)
      ).rows;
    });
    return new Map(rows.map((r) => [r.id, r.country]));
  }

  async language(applicantId: string): Promise<'az' | 'ru' | 'en'> {
    const row = (
      await sql<{
        preferred_language: string;
      }>`SELECT preferred_language FROM identity.applicant WHERE id = ${applicantId}::uuid`.execute(this.db)
    ).rows[0];
    const language = row?.preferred_language.trim() ?? 'az';
    return LANGUAGES.has(language) ? (language as 'az' | 'ru' | 'en') : 'az';
  }

  async programs(applicantId: string): Promise<readonly ProgramContext[]> {
    // the open applications first, then the three best shortlisted matches of the latest profile (a student who has not paid yet)
    const specs = await sql<{ spec_id: string }>`
      SELECT spec_id FROM (
        SELECT program_season_spec_id AS spec_id, 0 AS rank, created_at FROM apps.application
         WHERE applicant_id = ${applicantId}::uuid AND closed_at IS NULL
        UNION ALL
        SELECT m.program_season_spec_id, 1, m.created_at FROM matching.eligibility_match m
         WHERE m.applicant_id = ${applicantId}::uuid
           AND m.profile_version = (SELECT max(profile_version) FROM matching.eligibility_match WHERE applicant_id = ${applicantId}::uuid)
         ORDER BY 2, 3 DESC) x
      LIMIT 6`.execute(this.db);
    const ids = [...new Set(specs.rows.map((r) => r.spec_id))].slice(0, 5);
    if (ids.length === 0) return [];
    // the Wiki side runs as the read-only Wiki role: it cannot see an applicant table whatever the query says
    const rows = await runTx(this.db, 'DEFAULT', async (trx) => {
      await sql`SET LOCAL ROLE wiki_reader`.execute(trx);
      return (
        await sql<{ spec_id: string; university_id: string; city_id: string }>`
          SELECT s.id AS spec_id, p.university_id, u.city_id
            FROM wiki.program_season_spec s
            JOIN wiki.program p ON p.id = s.program_id
            JOIN wiki.university u ON u.id = p.university_id
           WHERE s.id = ANY(${ids}::uuid[])`.execute(trx)
      ).rows;
    });
    const byId = new Map(rows.map((r) => [r.spec_id, r]));
    return ids.flatMap((id) => {
      const r = byId.get(id);
      return r === undefined ? [] : [{ specId: r.spec_id, universityId: r.university_id, cityId: r.city_id }];
    });
  }
}
