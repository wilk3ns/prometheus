import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  checklistFor,
  extractDocuments,
  MINOR_CONSENT_PHASE,
  mandatoryFor,
  phaseOf,
  type BlueprintPayload,
} from '../../../apps/core/src/modules/apps/domain/blueprint.js';
import {
  handlingOf,
  sandboxDeclaredType,
} from '../../../apps/core/src/modules/vault/domain/requirement-handling.js';
import { readGoldenPlan } from '../../../apps/wiki-curator/src/curator/golden-importer.js';
import { goldenPath } from './support/golden.js';

/**
 * [T5-M-C][TC-15 Q3.2, H-2, H-3][T6 TC-18 3.2] the REAL golden records, read the way the curator imports them: the requirement code -> handling kind of
 * every document of both programmes (a new code fails the snapshot until a human classifies it), the PoliMi documents of
 * `application_documents[]` with their entry-level limits, and the phase / mandatory_if rules on the real WUT checklist.
 * Control (stated, run in this file): a handlingOf that answered GENERAL_VLM for everything fails the snapshot.
 */
const spec = (
  file: 'golden-polimi-msc-cse-2027.json' | 'golden-wut-bsc-cs-2027.json',
): Record<string, unknown> => {
  const doc = JSON.parse(readFileSync(goldenPath(file), 'utf8')) as Record<string, unknown>;
  return doc['layer_4_program_season_spec'] as Record<string, unknown>;
};
const kinds = (docs: ReturnType<typeof extractDocuments>, of: typeof handlingOf = handlingOf) =>
  Object.fromEntries(docs.map((d) => [d.requirement_code, of(d.requirement_code).kind]));

const WUT = extractDocuments(spec('golden-wut-bsc-cs-2027.json'));
const POLIMI = extractDocuments(spec('golden-polimi-msc-cse-2027.json'));
const wutPlan = await readGoldenPlan(goldenPath('golden-wut-bsc-cs-2027.json'));

describe('[TC-15 Q3.2] the golden requirement codes and how the vault handles them', () => {
  it('WUT snapshot: exactly one PASSPORT, the photo is PORTRAIT_PHOTO, visa and consents are HUMAN_ONLY, medical is HEALTH_ART9', () => {
    expect(kinds(WUT)).toEqual({
      ALL_ORIGINAL_DOCS_AND_VISA: 'HUMAN_ONLY',
      APP_FEE_PROOF_85_PLN: 'GENERAL_VLM',
      ELIGIBILITY_STATEMENT: 'GENERAL_VLM',
      ENGLISH_B2_CERTIFICATE: 'HUMAN_ONLY',
      HAGUE_APOSTILLE_ON_ATTESTAT: 'GENERAL_VLM',
      HIGH_SCHOOL_CERT_FINAL: 'GENERAL_VLM',
      MINOR_PARENTAL_CONSENT_WUT: 'HUMAN_ONLY',
      NAWA_RECOGNITION_STATEMENT: 'GENERAL_VLM',
      OCCUPATIONAL_MEDICAL_EXAM: 'HEALTH_ART9',
      ONLINE_ENTRANCE_INTERVIEW_PASS: 'GENERAL_VLM',
      PASSPORT: 'PASSPORT',
      PASSPORT_PHOTO: 'PORTRAIT_PHOTO',
      TRANSCRIPT_OF_RECORDS: 'GENERAL_VLM',
      TUITION_WIRE_RECEIPT: 'GENERAL_VLM',
    });
    expect(Object.values(kinds(WUT)).filter((k) => k === 'PASSPORT')).toHaveLength(1);
    expect(sandboxDeclaredType('PASSPORT', handlingOf('PASSPORT'))).toBe('PASSPORT_BIO');
  });

  it('PoliMi snapshot (H-2: the 10 documents of application_documents[]): CV and the letter are TEXT, no passport slot', () => {
    expect(kinds(POLIMI)).toEqual({
      BACHELOR_DIPLOMA_OR_ENROLLMENT: 'GENERAL_VLM',
      BACHELOR_TRANSCRIPT: 'GENERAL_VLM',
      CGPA_STATEMENT: 'GENERAL_VLM',
      COURSE_DESCRIPTIONS_SYLLABUS: 'GENERAL_VLM',
      CV_RESUME: 'TEXT',
      ENGLISH_CERT_OR_EMI_LETTER: 'HUMAN_ONLY',
      GRE_GENERAL: 'GENERAL_VLM',
      MOTIVATION_LETTER: 'TEXT',
      OFFICIAL_TRANSLATION_DEGREE_TRANSCRIPT: 'GENERAL_VLM',
      RECOMMENDATION_LETTER: 'GENERAL_VLM',
    });
    expect(POLIMI).toHaveLength(10);
  });

  it('CONTROL: a handlingOf that answered GENERAL_VLM for everything fails both snapshots (the passport would be judged as a transcript)', () => {
    const lazy = (): ReturnType<typeof handlingOf> => ({ kind: 'GENERAL_VLM', expected: [] });
    expect(kinds(WUT, lazy)['PASSPORT']).toBe('GENERAL_VLM');
    expect(kinds(WUT, lazy)['PASSPORT']).not.toBe(kinds(WUT)['PASSPORT']);
    expect(kinds(POLIMI, lazy)['CV_RESUME']).not.toBe(kinds(POLIMI)['CV_RESUME']);
  });
});

describe('[H-2] PoliMi application_documents[] and the entry-level limits', () => {
  it('CV_RESUME carries max_mb 4, max_pages 2, formats [PDF]; an unlimited entry stays unlimited (control)', () => {
    const cv = POLIMI.find((d) => d.requirement_code === 'CV_RESUME');
    expect(cv?.constraints).toMatchObject({ max_mb: 4, max_pages: 2, formats: ['PDF'] });
    expect(POLIMI.find((d) => d.requirement_code === 'GRE_GENERAL')?.is_mandatory).toBe(false);
    expect(extractDocuments({ application_documents: [] })).toEqual([]);
  });
});

describe('[H-3] phases and conditional mandatory documents on the real WUT checklist', () => {
  const payload = (docs: typeof WUT): BlueprintPayload =>
    ({ documents: docs, minor_consents: [] }) as unknown as BlueprintPayload;
  const gating = (isMinor: boolean): string[] =>
    checklistFor(payload(WUT), isMinor)
      .filter((i) => i.is_mandatory && i.phase === 'SUBMISSION')
      .map((i) => i.requirement_code);

  it('an adult WUT checklist is gated by submission items only: no post-admission, no on-arrival, no minor consent', () => {
    const adult = gating(false);
    for (const later of [
      'TUITION_WIRE_RECEIPT',
      'NAWA_RECOGNITION_STATEMENT',
      'ALL_ORIGINAL_DOCS_AND_VISA',
      'OCCUPATIONAL_MEDICAL_EXAM',
      'MINOR_PARENTAL_CONSENT_WUT',
    ])
      expect(adult, later).not.toContain(later);
    expect(adult).toContain('PASSPORT');
    // later-phase items are still ON the list
    expect(checklistFor(payload(WUT), false).map((i) => i.requirement_code)).toContain(
      'TUITION_WIRE_RECEIPT',
    );
  });

  it('[TC-16 M-2, ruling 2026-12-08 B] the WUT parental consent derived from the program entry IS that entry: ONE item MINOR_PARENTAL_CONSENT_WUT, ON_ARRIVAL, mandatory for a minor only, never gating READY_TO_SUBMIT; an adult has no mandatory consent item; control: the pre-ruling university code yields a second, gating item', () => {
    const consents = ['ORIGIN_EQUIVALENCY', 'UNIVERSITY', 'CITY'].flatMap((layer) =>
      wutPlan.nodes
        .filter((n) => n.layer === layer)
        .flatMap(
          (n) => (n.fields['minor_consents_json'] as Array<Record<string, unknown>> | undefined) ?? [],
        ),
    );
    expect(consents.map((c) => c['code'])).toContain('MINOR_PARENTAL_CONSENT_WUT');
    // the compile writes each consent's phase from MINOR_CONSENT_PHASE; `phases` lets a control compile with an empty table
    const payloadOf = (
      list: Array<Record<string, unknown>>,
      phases: Readonly<Record<string, string>> = MINOR_CONSENT_PHASE,
    ) =>
      ({
        documents: WUT,
        minor_consents: list.map((c) => ({
          ...c,
          source: 'UNIVERSITY',
          phase: phases[String(c['code'])] ?? 'SUBMISSION',
        })),
      }) as unknown as BlueprintPayload;
    const items = (isMinor: boolean, list = consents) => checklistFor(payloadOf(list), isMinor);
    const gates = (isMinor: boolean, list = consents): string[] =>
      items(isMinor, list)
        .filter((i) => i.is_mandatory && i.phase === 'SUBMISSION')
        .map((i) => i.requirement_code);
    const consentItems = (isMinor: boolean, list = consents) =>
      items(isMinor, list).filter((i) => /PARENTAL_CONSENT/.test(i.requirement_code));

    // a minor: exactly one WUT consent item, on arrival, mandatory, not a submission gate
    expect(consentItems(true)).toEqual([
      expect.objectContaining({
        requirement_code: 'MINOR_PARENTAL_CONSENT_WUT',
        is_mandatory: true,
        phase: 'ON_ARRIVAL',
      }),
    ]);
    expect(gates(true)).not.toContain('MINOR_PARENTAL_CONSENT_WUT');
    // [H7: superseded by TC-18 7 / H-3] NFZ (city) and NAWA SYRENA (origin) are presented on arrival too: neither gates, both are mandatory for a minor
    expect(gates(true)).not.toContain('NFZ_PARENT_CONSENT');
    expect(gates(true)).not.toContain('NAWA_SYRENA_GUARDIAN_DECLARATION');
    for (const code of ['NFZ_PARENT_CONSENT', 'NAWA_SYRENA_GUARDIAN_DECLARATION'])
      expect(items(true)).toContainEqual(
        expect.objectContaining({ requirement_code: code, is_mandatory: true, phase: 'ON_ARRIVAL' }),
      );
    // CONTROL: with an empty phase table both gate the submission (the previous behaviour)
    const noTable = checklistFor(payloadOf(consents, {}), true)
      .filter((i) => i.is_mandatory && i.phase === 'SUBMISSION')
      .map((i) => i.requirement_code);
    expect(noTable).toContain('NFZ_PARENT_CONSENT');
    expect(noTable).toContain('NAWA_SYRENA_GUARDIAN_DECLARATION');
    // an adult: the single item exists (it is a program document) and is not mandatory; no other consent item
    expect(consentItems(false)).toEqual([
      expect.objectContaining({ requirement_code: 'MINOR_PARENTAL_CONSENT_WUT', is_mandatory: false }),
    ]);
    for (const code of ['NFZ_PARENT_CONSENT', 'NAWA_SYRENA_GUARDIAN_DECLARATION'])
      expect(gates(false)).not.toContain(code);

    // CONTROL: the pre-ruling data (the university consent under its own code) gives two items and gates the minor at submission
    const legacy = consents.map((c) =>
      c['code'] === 'MINOR_PARENTAL_CONSENT_WUT' ? { ...c, code: 'WUT_ISO_PARENTAL_CONSENT' } : c,
    );
    expect(consentItems(true, legacy)).toHaveLength(2);
    expect(gates(true, legacy)).toContain('WUT_ISO_PARENTAL_CONSENT');
  });

  it('an unknown stage key and an unknown predicate GATE (fail closed); mandatory_stage POST_APP_* is post-admission', () => {
    expect(phaseOf('some_new_stage', undefined)).toBe('SUBMISSION');
    expect(phaseOf('stage_3_post_qualified_admission_irk', undefined)).toBe('POST_ADMISSION');
    expect(phaseOf('stage_4_on_arrival_originals_iso', undefined)).toBe('ON_ARRIVAL');
    expect(phaseOf('application_documents', 'POST_APP_FEE')).toBe('POST_ADMISSION');
    expect(mandatoryFor({ is_mandatory: true, mandatory_if: 'original_lang NOT IN [en]' }, false)).toBe(true);
    expect(mandatoryFor({ is_mandatory: true, mandatory_if: 'age_at_registration < 18' }, false)).toBe(false);
    expect(mandatoryFor({ is_mandatory: true, mandatory_if: 'age_at_registration < 18' }, true)).toBe(true);
    expect(mandatoryFor({ is_mandatory: false, mandatory_if: null }, true)).toBe(false);
  });
});
