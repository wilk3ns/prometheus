/**
 * The Wiki state `pnpm smoke:t5` needs beyond the two golden imports, written through the same single-writer role the curator uses
 * (`wiki_writer`). The golden WUT file yields exactly ONE DEEP_VERIFIED Bachelor programme (`wut:bsc-cs-networks`); its siblings are
 * BASELINE stubs, and WF-02 never compiles from a BASELINE node. The journey needs a second DEEP_VERIFIED programme (shared slot
 * groups, a warm Wiki hit) and a higher-tier one (a paid swap), so both are CLONED from the golden spec, field for field.
 */
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'kysely';
import { connectAs, type Database } from '@prometheus/db';
import { goldenPath } from '../test/support/golden.js';
import { SEASON, secret } from './smoke-kit.js';

export const GOLDEN_WUT = 'wut:bsc-cs-networks';
/** A BASELINE stub the golden import creates; promoted to DEEP_VERIFIED by cloning the golden spec. */
export const SECOND_DEEP = 'wut:bsc-power-eng';
/** A programme at a higher pricing tier (T3) than WUT (T2): the target of the paid swap. */
export const HIGHER_TIER = 'wutplus:bsc-cs-networks';
export const POLIMI = 'polimi:msc-cse';
/** A second DEEP Master's programme (a clone of the PoliMi spec): the first order of a student needs two applications. */
export const POLIMI_SECOND = 'polimi:msc-cse-b';

export function writerConnection(): Promise<Database> {
  return connectAs('wiki_writer', {
    host: process.env['PG_HOST'] ?? 'localhost',
    port: Number(process.env['PG_PORT'] ?? '5432'),
    database: process.env['PG_DATABASE'] ?? 'prometheus',
    password: secret('wiki_writer_db_password'),
    applicationName: 'smoke-t5-seed',
  });
}

const SPEC_COLUMNS = [
  'wiki_status',
  'verification_score',
  'accepted_prior_fields_json',
  'predicted_grades_accepted',
  'min_gpa_100',
  'min_math_100',
  'high_school_emi_accepted',
  'min_bsc_emi_pct',
  'min_english_requirements_json',
  'required_entrance_exams_json',
  'schooling_11yr_override',
  'app_window_open_at',
  'app_window_close_at',
  'qualified_docs_deadline_at',
  'classes_start_date',
  'official_portal_fee_eur_cents',
  'program_requirements_json',
  'citations_json',
  'slot_completeness_json',
  'agent_slice_card_json',
  'locked_fields_json',
] as const;

/**
 * Promotes SECOND_DEEP to DEEP_VERIFIED with the spec of HIGHER_TIER (itself a clone of the BASE golden spec, and untouched by golden
 * imports: an import resets the BASELINE siblings of the golden programme, and a tightened golden would otherwise be copied too).
 */
export async function promoteSecondDeep(db: Database): Promise<void> {
  const cols = sql.join(SPEC_COLUMNS.map((c) => sql.ref(c)));
  const fromSource = sql.join(SPEC_COLUMNS.map((c) => sql`g.${sql.ref(c)}`));
  await sql`UPDATE wiki.program_season_spec t
               SET (verification_depth, version, verified_at, ${cols}) = ('DEEP_VERIFIED', t.version + 1, now(), ${fromSource})
              FROM (SELECT * FROM wiki.program_season_spec WHERE program_id = ${HIGHER_TIER} AND admission_season = ${SEASON}) g
             WHERE t.program_id = ${SECOND_DEEP} AND t.admission_season = ${SEASON}`.execute(db);
}

/** Seeds SECOND_DEEP (promoted) and HIGHER_TIER (new university + programme + spec), both DEEP_VERIFIED clones of the golden spec. */
export async function seedClones(db: Database): Promise<void> {
  const cols = sql.join(SPEC_COLUMNS.map((c) => sql.ref(c)));
  const fromGolden = sql.join(SPEC_COLUMNS.map((c) => sql`g.${sql.ref(c)}`));
  const golden = sql`(SELECT * FROM wiki.program_season_spec WHERE program_id = ${GOLDEN_WUT} AND admission_season = ${SEASON}) g`;
  await sql`INSERT INTO wiki.university (id, name_en, country_iso2, city_id, institution_type, official_domain, official_email_domains_json,
                                         primary_portal_type, portal_url, sends_email_notifications, credit_card_accepted, pricing_tier_code,
                                         minor_consents_json, general_rules_json, citations_json, slot_completeness_json, agent_slice_card_json,
                                         verification_depth, verification_score, locked_fields_json)
            SELECT 'wutplus', 'Warsaw Plus Smoke University', country_iso2, city_id, institution_type, official_domain, official_email_domains_json,
                   primary_portal_type, portal_url, sends_email_notifications, credit_card_accepted, 'T3',
                   minor_consents_json, general_rules_json, citations_json, slot_completeness_json, agent_slice_card_json,
                   verification_depth, verification_score, locked_fields_json
              FROM wiki.university WHERE id = 'wut'
            ON CONFLICT (id) DO NOTHING`.execute(db);
  await sql`INSERT INTO wiki.program (id, university_id, name_en, degree_level, field_code, instruction_language, duration_semesters, ects_total, official_program_url)
            SELECT ${HIGHER_TIER}, 'wutplus', 'Computer Science (Plus)', degree_level, field_code, instruction_language, duration_semesters, ects_total, official_program_url
              FROM wiki.program WHERE id = ${GOLDEN_WUT}
            ON CONFLICT (id) DO NOTHING`.execute(db);
  const exists = await sql<{ n: string }>`
    SELECT count(*) AS n FROM wiki.program_season_spec WHERE program_id = ${HIGHER_TIER} AND admission_season = ${SEASON}`.execute(
    db,
  );
  if (Number(exists.rows[0]?.n ?? 0) === 0) {
    await sql`INSERT INTO wiki.program_season_spec (id, program_id, admission_season, verification_depth, tuition_annual_eur, ${cols})
              SELECT gen_random_uuid(), ${HIGHER_TIER}, ${SEASON}, 'DEEP_VERIFIED', tuition_annual_eur, ${fromGolden}
                FROM ${golden}`.execute(db);
  }

  await promoteSecondDeep(db);

  await sql`INSERT INTO wiki.program (id, university_id, name_en, degree_level, field_code, instruction_language, duration_semesters, ects_total, official_program_url)
            SELECT ${POLIMI_SECOND}, university_id, name_en || ' (B)', degree_level, field_code, instruction_language, duration_semesters, ects_total, official_program_url
              FROM wiki.program WHERE id = ${POLIMI}
            ON CONFLICT (id) DO NOTHING`.execute(db);
  const polimi = sql`(SELECT * FROM wiki.program_season_spec WHERE program_id = ${POLIMI} AND admission_season = ${SEASON}) g`;
  const second = await sql<{ n: string }>`
    SELECT count(*) AS n FROM wiki.program_season_spec WHERE program_id = ${POLIMI_SECOND} AND admission_season = ${SEASON}`.execute(
    db,
  );
  if (Number(second.rows[0]?.n ?? 0) === 0) {
    await sql`INSERT INTO wiki.program_season_spec (id, program_id, admission_season, verification_depth, tuition_annual_eur, ${cols})
              SELECT gen_random_uuid(), ${POLIMI_SECOND}, ${SEASON}, 'DEEP_VERIFIED', tuition_annual_eur, ${fromGolden}
                FROM ${polimi}`.execute(db);
  }
}

/** A copy of the golden WUT file whose accepted prior fields no longer include the persona's field: a tightened revision. */
export function tightenedGoldenFile(): string {
  const raw = JSON.parse(readFileSync(goldenPath('golden-wut-bsc-cs-2027.json'), 'utf8')) as {
    layer_4_program_season_spec: { accepted_prior_fields: { exact: string[]; adjacent: string[] } };
  };
  const fields = raw.layer_4_program_season_spec.accepted_prior_fields;
  fields.exact = fields.exact.filter((f) => f !== 'STEM_QRUP_1');
  fields.adjacent = fields.adjacent.filter((f) => f !== 'STEM_QRUP_1');
  const file = join(mkdtempSync(join(tmpdir(), 'smoke5-golden-')), 'golden-wut-bsc-cs-2027.json');
  writeFileSync(file, JSON.stringify(raw, null, 2));
  return file;
}
