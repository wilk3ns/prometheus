import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { connectAs, type Database } from '@prometheus/db';
import { adminSql, ensureOriginRule, itConnection } from '@prometheus/db/testing';
import type { CartItem } from '@prometheus/contracts';
import type { Harness } from './core-it.js';

/**
 * Shared seeding of the WF-02 ITs: a Turkish university chain (country rule, city, origin rule, university, housing, program,
 * season spec) at a chosen verification depth per node, written through `wiki_writer` (the only wiki writer), and a buyer
 * profile whose frozen snapshot matches it. Destination `TR` and diploma country `GE` are used by no other IT file, so
 * the natural keys of the shared country / origin nodes are this suite's alone.
 */
export const SEASON = '2027-FALL';
export type Depth = 'BASELINE' | 'DEEP_VERIFIED' | 'QUARANTINED';

export interface BlueprintCatalogOptions {
  readonly spec?: Depth;
  readonly university?: Depth;
  readonly city?: Depth;
  readonly housing?: Depth | null;
  readonly minGpa100?: number | null;
  readonly documentStages?: Record<string, unknown>;
  /** `program_requirements_json.accepted_languages_without_translation` (the PoliMi rule); absent: the programme lists none. */
  readonly acceptedLanguagesWithoutTranslation?: readonly string[];
  readonly minorConsent?: boolean;
  readonly closeAt?: string;
}

export interface BlueprintCatalog {
  readonly item: CartItem;
  readonly tag: string;
  readonly universityId: string;
  readonly cityId: string;
  readonly specKey: string;
  readonly specId: string;
}

const CITATIONS = JSON.stringify([
  {
    source_url: 'https://example.test/official',
    verbatim_quote: 'official requirement quote used by the integration seed',
    retrieved_at: '2026-12-01T00:00:00Z',
    field_path: 'x',
  },
]);
const deepCols = (depth: Depth) =>
  depth === 'DEEP_VERIFIED'
    ? { verification_depth: depth, verification_score: 0.96, citations_json: CITATIONS }
    : { verification_depth: depth };

export async function seedBlueprintCatalog(
  callerTag: string,
  options: BlueprintCatalogOptions = {},
): Promise<BlueprintCatalog> {
  // 64 bits of randomness on top of the caller's label: a 4-hex suffix collided on `city_profile_pkey` now and then across a long run
  const tag = `${callerTag}${randomUUID().replaceAll('-', '').slice(0, 16)}`;
  const writer: Database = await connectAs('wiki_writer', itConnection('wiki_writer'));
  try {
    const cityId = `TR-B${tag.toUpperCase()}`;
    const uni = `ub${tag}`;
    const programId = `${uni}:bsc`;
    const minorConsents =
      options.minorConsent === true
        ? JSON.stringify([
            {
              code: 'MINOR_PARENTAL_CONSENT_WUT',
              authority: 'Test Authority',
              description: 'Parent consent',
              form_url: null,
            },
          ])
        : '[]';
    await ensureOriginRule(writer, {
      destination_country_iso2: 'TR',
      citizenship_country: 'AZ',
      diploma_origin_country: 'GE',
      diploma_type: 'CIS_11YR_ATTESTAT',
      admission_season: SEASON,
      equivalency_policy: 'DIRECT',
      national_recognition_lead_days: 0,
    });
    await writer
      .updateTable('wiki.origin_equivalency_rule')
      .set({ verification_depth: 'DEEP_VERIFIED', verification_score: 0.96, citations_json: CITATIONS })
      .where('destination_country_iso2', '=', 'TR')
      .where('citizenship_country', '=', 'AZ')
      .where('diploma_origin_country', '=', 'GE')
      .where('admission_season', '=', SEASON)
      .execute();
    await writer
      .insertInto('wiki.destination_country_rule')
      .values({
        id: randomUUID(),
        country_iso2: 'TR',
        admission_season: SEASON,
        rules_payload_json: JSON.stringify({ country_iso2: 'TR', note: 'it' }),
        ...deepCols('DEEP_VERIFIED'),
      })
      .onConflict((oc) => oc.columns(['country_iso2', 'admission_season']).doNothing())
      .execute();
    await writer
      .insertInto('wiki.city_profile')
      .values({
        id: cityId,
        country_iso2: 'TR',
        city_name_en: 'Blueprint IT city',
        attributes_json: '{}',
        ...deepCols(options.city ?? 'DEEP_VERIFIED'),
      })
      .execute();
    await writer
      .insertInto('wiki.university')
      .values({
        id: uni,
        name_en: `Blueprint IT University ${tag}`,
        country_iso2: 'TR',
        city_id: cityId,
        institution_type: 'PUBLIC',
        official_domain: 'example.edu.tr',
        primary_portal_type: 'DIRECT',
        portal_url: 'https://portal.example.edu.tr/apply',
        sends_email_notifications: false,
        pricing_tier_code: 'T2',
        credit_card_accepted: true,
        minor_consents_json: minorConsents,
        general_rules_json: '{}',
        ...deepCols(options.university ?? 'DEEP_VERIFIED'),
      })
      .execute();
    if (options.housing !== null && options.housing !== undefined) {
      await writer
        .insertInto('wiki.university_housing')
        .values({
          id: randomUUID(),
          university_id: uni,
          rates_season: '2026-2027',
          official_info_url: 'https://example.edu.tr/dorms',
          monthly_min_eur: 120,
          monthly_max_eur: 300,
          critical_rules_json: '{}',
          ...deepCols(options.housing),
        })
        .execute();
    }
    await writer
      .insertInto('wiki.program')
      .values({
        id: programId,
        university_id: uni,
        name_en: `BSc ${tag}`,
        degree_level: 'BACHELOR',
        field_code: 'CS_IT',
        instruction_language: 'en',
        duration_semesters: 8,
        official_program_url: 'https://example.edu.tr/program',
      })
      .execute();
    const specId = randomUUID();
    await writer
      .insertInto('wiki.program_season_spec')
      .values({
        id: specId,
        program_id: programId,
        admission_season: SEASON,
        wiki_status: 'ACTIVE',
        tuition_annual_eur: 4000,
        accepted_prior_fields_json: JSON.stringify({ exact: ['STEM_QRUP_1'], adjacent: [] }),
        predicted_grades_accepted: true,
        min_gpa_100: options.minGpa100 ?? null,
        min_english_requirements_json: JSON.stringify({
          min_cefr: 'B2',
          accepted_tests: [],
          rejected_tests: [],
          other_accepted: [],
        }),
        app_window_close_at: options.closeAt ?? '2027-07-15T21:59:00Z',
        program_requirements_json: JSON.stringify({
          ...(options.acceptedLanguagesWithoutTranslation === undefined
            ? {}
            : { accepted_languages_without_translation: options.acceptedLanguagesWithoutTranslation }),
          document_stages: options.documentStages ?? {
            stage_1: [
              { code: 'PASSPORT', mandatory: true, constraints: { max_mb: 5, formats: ['PDF', 'JPEG'] } },
              { code: 'TRANSCRIPT_OF_RECORDS', mandatory: true },
              { code: 'MOTIVATION_LETTER', mandatory: false },
            ],
          },
        }),
        official_portal_fee_eur_cents: 8500,
        ...deepCols(options.spec ?? 'DEEP_VERIFIED'),
      })
      .execute();
    return {
      item: { program_id: programId, admission_season: SEASON },
      tag,
      universityId: uni,
      cityId,
      specKey: `${programId}:${SEASON}`,
      specId,
    };
  } finally {
    await writer.destroy();
  }
}

/** The buyer's academic profile, matching `seedBlueprintCatalog` (AZ citizen, GE diploma): inserted BEFORE the first quote. */
export async function seedBuyerProfile(
  h: Harness,
  applicantId: string,
  over: { readonly gpa?: number; readonly priorField?: string; readonly priorLanguage?: string } = {},
): Promise<void> {
  await sql`INSERT INTO intake.academic_profile
      (applicant_id, diploma_country, diploma_type, years_of_schooling, diploma_status, prior_instruction_language,
       prior_field_code, gpa_normalized_100, target_degree, target_season, annual_budget_eur, completeness_pct)
    VALUES (${applicantId}::uuid, 'GE', 'CIS_11YR_ATTESTAT', 11, 'ISSUED', ${over.priorLanguage ?? 'az'}, ${over.priorField ?? 'STEM_QRUP_1'},
            ${over.gpa ?? 85}, 'BACHELOR', '2027-FALL', 9000, 100)
    ON CONFLICT (applicant_id) DO NOTHING`.execute(h.runtime.db);
}

/** Promotes / demotes a node as the CURATOR would (a `wiki_writer` write bumping the version). */
export async function setNodeDepth(
  table: 'wiki.program_season_spec' | 'wiki.university' | 'wiki.city_profile',
  key: { readonly id: string },
  depth: Depth,
): Promise<void> {
  const writer: Database = await connectAs('wiki_writer', itConnection('wiki_writer'));
  try {
    await writer
      .updateTable(table)
      .set({
        ...deepCols(depth),
        version: sql<number>`version + 1`,
      })
      .where('id', '=', key.id)
      .execute();
  } finally {
    await writer.destroy();
  }
}

export async function waitFor<T>(
  what: string,
  probe: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs = 20_000,
  stepMs = 150,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await probe();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

export const workflowStatus = (id: string): string =>
  adminSql(`SELECT status FROM dbos_core.workflow_status WHERE workflow_uuid = '${id}'`);

/** `status | error` of a workflow row (diagnostics for a failed wait). */
export const workflowDebug = (id: string): string =>
  adminSql(
    `SELECT status || ' | ' || coalesce(left(error, 300), '') FROM dbos_core.workflow_status WHERE workflow_uuid = '${id}'`,
  );
