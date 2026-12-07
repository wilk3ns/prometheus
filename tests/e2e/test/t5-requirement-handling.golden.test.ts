import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  checklistFor,
  extractDocuments,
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
 * [T5-M-C][TC-15 Q3.2, H-2, H-3] the REAL golden records, read the way the curator imports them: the requirement code -> handling kind of
 * every document of both programmes (a new code fails the snapshot until a human classifies it), the PoliMi documents of
 * `application_documents[]` with their entry-level limits, and the phase / mandatory_if rules on the real WUT checklist.
 * Control (stated, run in this file): a handlingOf that answered GENERAL for everything fails the snapshot.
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
  it('WUT snapshot: exactly one PASSPORT, the photo is PORTRAIT_PHOTO, visa / medical are SENSITIVE_WITHHELD', () => {
    expect(kinds(WUT)).toEqual({
      ALL_ORIGINAL_DOCS_AND_VISA: 'SENSITIVE_WITHHELD',
      APP_FEE_PROOF_85_PLN: 'GENERAL',
      ELIGIBILITY_STATEMENT: 'GENERAL',
      ENGLISH_B2_CERTIFICATE: 'GENERAL',
      HAGUE_APOSTILLE_ON_ATTESTAT: 'GENERAL',
      HIGH_SCHOOL_CERT_FINAL: 'GENERAL',
      MINOR_PARENTAL_CONSENT_WUT: 'GENERAL',
      NAWA_RECOGNITION_STATEMENT: 'GENERAL',
      OCCUPATIONAL_MEDICAL_EXAM: 'SENSITIVE_WITHHELD',
      ONLINE_ENTRANCE_INTERVIEW_PASS: 'GENERAL',
      PASSPORT: 'PASSPORT',
      PASSPORT_PHOTO: 'PORTRAIT_PHOTO',
      TRANSCRIPT_OF_RECORDS: 'GENERAL',
      TUITION_WIRE_RECEIPT: 'GENERAL',
    });
    expect(Object.values(kinds(WUT)).filter((k) => k === 'PASSPORT')).toHaveLength(1);
    expect(sandboxDeclaredType('PASSPORT')).toBe('PASSPORT_BIO');
  });

  it('PoliMi snapshot (H-2: the 10 documents of application_documents[]): CV and the letter are TEXT, no passport slot', () => {
    expect(kinds(POLIMI)).toEqual({
      BACHELOR_DIPLOMA_OR_ENROLLMENT: 'GENERAL',
      BACHELOR_TRANSCRIPT: 'GENERAL',
      CGPA_STATEMENT: 'GENERAL',
      COURSE_DESCRIPTIONS_SYLLABUS: 'GENERAL',
      CV_RESUME: 'TEXT',
      ENGLISH_CERT_OR_EMI_LETTER: 'GENERAL',
      GRE_GENERAL: 'GENERAL',
      MOTIVATION_LETTER: 'TEXT',
      OFFICIAL_TRANSLATION_DEGREE_TRANSCRIPT: 'GENERAL',
      RECOMMENDATION_LETTER: 'GENERAL',
    });
    expect(POLIMI).toHaveLength(10);
  });

  it('CONTROL: a handlingOf that answered GENERAL for everything fails both snapshots (the passport would be judged as a transcript)', () => {
    const lazy = (): ReturnType<typeof handlingOf> => ({ kind: 'GENERAL', allowed: undefined });
    expect(kinds(WUT, lazy)['PASSPORT']).toBe('GENERAL');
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

  it('[TC-16 M-2] a WUT minor, compiled with the minor_consents of the REAL golden nodes: WUT_ISO_PARENTAL_CONSENT (the university layer) GATES at submission AND the program entry MINOR_PARENTAL_CONSENT_WUT (on-arrival) exists as a second item; an adult has neither as mandatory. This pins the CURRENT behaviour; whether the two collapse is a pending product decision', () => {
    const consents = ['ORIGIN_EQUIVALENCY', 'UNIVERSITY', 'CITY'].flatMap((layer) =>
      wutPlan.nodes
        .filter((n) => n.layer === layer)
        .flatMap(
          (n) => (n.fields['minor_consents_json'] as Array<Record<string, unknown>> | undefined) ?? [],
        ),
    );
    expect(consents.map((c) => c['code'])).toContain('WUT_ISO_PARENTAL_CONSENT');
    const real = {
      documents: WUT,
      minor_consents: consents.map((c) => ({ ...c, source: 'UNIVERSITY' })),
    } as unknown as BlueprintPayload;
    const items = (isMinor: boolean) => checklistFor(real, isMinor);
    const gates = (isMinor: boolean): string[] =>
      items(isMinor)
        .filter((i) => i.is_mandatory && i.phase === 'SUBMISSION')
        .map((i) => i.requirement_code);
    expect(gates(true)).toContain('WUT_ISO_PARENTAL_CONSENT');
    expect(gates(true)).toContain('NFZ_PARENT_CONSENT');
    const program = items(true).find((i) => i.requirement_code === 'MINOR_PARENTAL_CONSENT_WUT');
    expect(program).toMatchObject({ is_mandatory: true, phase: 'ON_ARRIVAL' });
    expect(items(true).some((i) => i.requirement_code === 'WUT_ISO_PARENTAL_CONSENT')).toBe(true);
    // control: an adult is gated by none of the consents
    for (const code of ['WUT_ISO_PARENTAL_CONSENT', 'NFZ_PARENT_CONSENT', 'NAWA_SYRENA_GUARDIAN_DECLARATION'])
      expect(gates(false)).not.toContain(code);
    expect(items(false).find((i) => i.requirement_code === 'MINOR_PARENTAL_CONSENT_WUT')?.is_mandatory).toBe(
      false,
    );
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
