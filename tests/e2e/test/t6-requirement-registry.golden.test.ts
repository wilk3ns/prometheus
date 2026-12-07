import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { extractDocuments } from '../../../apps/core/src/modules/apps/domain/blueprint.js';
import {
  REQUIREMENT_REGISTRY,
  REQUIREMENT_REGISTRY_VERSION,
  registryHandlingOf,
  type RegistryHandling,
} from '../../../apps/core/src/modules/vault/domain/requirement-registry.js';
import { readGoldenPlan } from '../../../apps/wiki-curator/src/curator/golden-importer.js';
import { goldenPath } from './support/golden.js';

/**
 * [T6-G3][TC-18 3.1 / 3.2] the requirement registry covers every code the two golden programs can ask for (documents and minor
 * consents); a code the registry does not know is UNCLASSIFIED (control: FOO_BAR_DOC injected into a copied golden fails the coverage);
 * the exhaustive table is frozen next to its version (snapshot + mutation control).
 */
const FILES = ['golden-wut-bsc-cs-2027.json', 'golden-polimi-msc-cse-2027.json'] as const;

const codesOf = async (file: (typeof FILES)[number], inject?: string): Promise<string[]> => {
  const doc = JSON.parse(readFileSync(goldenPath(file), 'utf8')) as Record<string, unknown>;
  const spec = doc['layer_4_program_season_spec'] as Record<string, unknown>;
  const docs = extractDocuments(spec).map((d) => d.requirement_code);
  const plan = await readGoldenPlan(goldenPath(file));
  const consents = plan.nodes.flatMap(
    (n) => (n.fields['minor_consents_json'] as Array<{ code: string }> | undefined) ?? [],
  );
  return [...docs, ...consents.map((c) => c.code), ...(inject === undefined ? [] : [inject])];
};

type Row = readonly [code: string, kind: string, expected?: readonly string[]];

/**
 * The frozen exhaustive registry (TC-22 TQ1 / reviewer cycle 2): every row, so a one-line edit (e.g. a health certificate moved to
 * GENERAL_VLM) fails here. Changing a row bumps REQUIREMENT_REGISTRY_VERSION and this fixture together (governance PR).
 */
const FROZEN_SNAPSHOT = {
  version: 1,
  rows: [
    ['ALL_ORIGINAL_DOCS_AND_VISA', 'HUMAN_ONLY'],
    ['APP_FEE_PROOF_85_PLN', 'GENERAL_VLM', ['OTHER', 'LETTER']],
    ['BACHELOR_DIPLOMA_OR_ENROLLMENT', 'GENERAL_VLM', ['DIPLOMA', 'CERTIFICATE', 'LETTER']],
    ['BACHELOR_TRANSCRIPT', 'GENERAL_VLM', ['TRANSCRIPT', 'CERTIFICATE']],
    ['CGPA_STATEMENT', 'GENERAL_VLM', ['CERTIFICATE', 'LETTER', 'TRANSCRIPT']],
    ['COURSE_DESCRIPTIONS_SYLLABUS', 'GENERAL_VLM', ['OTHER', 'TRANSCRIPT', 'LETTER', 'CERTIFICATE']],
    ['CV_RESUME', 'TEXT'],
    ['DISABILITY_CERT', 'HEALTH_ART9'],
    ['ELIGIBILITY_STATEMENT', 'GENERAL_VLM', ['LETTER', 'CERTIFICATE']],
    ['ENGLISH_B2_CERTIFICATE', 'HUMAN_ONLY'],
    ['ENGLISH_CERT_OR_EMI_LETTER', 'HUMAN_ONLY'],
    ['GRE_GENERAL', 'GENERAL_VLM', ['CERTIFICATE', 'OTHER']],
    ['HAGUE_APOSTILLE_ON_ATTESTAT', 'GENERAL_VLM', ['CERTIFICATE', 'DIPLOMA']],
    ['HIGH_SCHOOL_CERT_FINAL', 'GENERAL_VLM', ['DIPLOMA', 'CERTIFICATE', 'TRANSCRIPT']],
    ['MEDICAL_CERTIFICATE', 'HEALTH_ART9'],
    ['MINOR_PARENTAL_CONSENT_WUT', 'HUMAN_ONLY'],
    ['MOTIVATION_LETTER', 'TEXT'],
    ['NAWA_RECOGNITION_STATEMENT', 'GENERAL_VLM', ['CERTIFICATE', 'LETTER']],
    ['NAWA_SYRENA_GUARDIAN_DECLARATION', 'HUMAN_ONLY'],
    ['NFZ_PARENT_CONSENT', 'HUMAN_ONLY'],
    ['OCCUPATIONAL_MEDICAL_EXAM', 'HEALTH_ART9'],
    ['OFFICIAL_TRANSLATION_DEGREE_TRANSCRIPT', 'GENERAL_VLM', ['TRANSCRIPT', 'DIPLOMA', 'CERTIFICATE']],
    ['ONLINE_ENTRANCE_INTERVIEW_PASS', 'GENERAL_VLM', ['LETTER', 'CERTIFICATE', 'OTHER']],
    ['PASSPORT', 'PASSPORT'],
    ['PASSPORT_BIO', 'PASSPORT'],
    ['PASSPORT_PHOTO', 'PORTRAIT_PHOTO'],
    ['PHOTO', 'PORTRAIT_PHOTO'],
    ['RECOMMENDATION_LETTER', 'GENERAL_VLM', ['LETTER']],
    ['SOP', 'TEXT'],
    ['STUDENT_PHOTO', 'PORTRAIT_PHOTO'],
    ['TRANSCRIPT_OF_RECORDS', 'GENERAL_VLM', ['TRANSCRIPT', 'DIPLOMA', 'CERTIFICATE']],
    ['TUITION_WIRE_RECEIPT', 'GENERAL_VLM', ['OTHER', 'LETTER']],
    ['VACCINATION_RECORD', 'HEALTH_ART9'],
  ] as readonly Row[],
};

const snapshotOf = (registry: Readonly<Record<string, RegistryHandling>>): typeof FROZEN_SNAPSHOT => ({
  version: REQUIREMENT_REGISTRY_VERSION,
  rows: Object.entries(registry)
    .map(([code, h]): Row => (h.kind === 'GENERAL_VLM' ? [code, h.kind, [...h.expected]] : [code, h.kind]))
    .sort((x, y) => x[0].localeCompare(y[0])),
});

const unregistered = (codes: readonly string[]): string[] =>
  [...new Set(codes)].filter((c) => registryHandlingOf(c).kind === 'UNCLASSIFIED').sort();

describe('[T6-G3][3.1] requirement registry coverage over the golden programs', () => {
  it('every document code and every minor-consent code of both goldens is registered (0 UNCLASSIFIED)', async () => {
    for (const file of FILES) expect(unregistered(await codesOf(file)), file).toEqual([]);
  });

  it('CONTROL: an injected FOO_BAR_DOC is UNCLASSIFIED and fails the coverage; health-like only from the health tokens', async () => {
    expect(unregistered(await codesOf(FILES[0], 'FOO_BAR_DOC'))).toEqual(['FOO_BAR_DOC']);
    expect(registryHandlingOf('FOO_BAR_DOC')).toEqual({ kind: 'UNCLASSIFIED', healthLike: false });
    expect(registryHandlingOf('STUDENT_MEDICAL_FORM')).toEqual({ kind: 'UNCLASSIFIED', healthLike: true });
    expect(registryHandlingOf('RESIDENCE_PERMIT')).toEqual({ kind: 'UNCLASSIFIED', healthLike: false }); // identity tokens no longer decide
  });

  it('the exhaustive snapshot (all 33 rows: code, kind, expected classes) equals the registry at the version it was frozen with', () => {
    expect(snapshotOf(REQUIREMENT_REGISTRY)).toEqual(FROZEN_SNAPSHOT);
  });

  it('CONTROL: one row moved (DISABILITY_CERT -> GENERAL_VLM) in a copy breaks the snapshot, as does a changed expected class', () => {
    const moved = {
      ...REQUIREMENT_REGISTRY,
      DISABILITY_CERT: { kind: 'GENERAL_VLM', expected: ['CERTIFICATE'] },
    };
    expect(snapshotOf(moved as Readonly<Record<string, RegistryHandling>>)).not.toEqual(FROZEN_SNAPSHOT);
    const widened = {
      ...REQUIREMENT_REGISTRY,
      RECOMMENDATION_LETTER: { kind: 'GENERAL_VLM', expected: ['LETTER', 'OTHER'] },
    };
    expect(snapshotOf(widened as Readonly<Record<string, RegistryHandling>>)).not.toEqual(FROZEN_SNAPSHOT);
  });
});
