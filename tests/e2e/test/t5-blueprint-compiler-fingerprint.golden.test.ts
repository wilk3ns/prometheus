import { readFileSync } from 'node:fs';
import { canonicalJson, sha256Hex } from '@prometheus/kernel';
import { describe, expect, it } from 'vitest';
import {
  BLUEPRINT_COMPILER_VERSION,
  compileBlueprint,
  type BlueprintSources,
  type MinorConsentFact,
} from '../../../apps/core/src/modules/apps/domain/blueprint.js';
import { readGoldenPlan } from '../../../apps/wiki-curator/src/curator/golden-importer.js';
import { goldenPath } from './support/golden.js';

/**
 * [T5-M-C][TC-17 M-1] the compile output of the REAL golden programmes is pinned next to BLUEPRINT_COMPILER_VERSION. The stored
 * artifact is immutable per (composite key, node versions, compiler version): change what the compiler emits and this fails until
 * the constant is bumped and the fingerprints re-pinned together. Control (run below): a one-field change of the compile output
 * moves the fingerprint.
 */
// 5 -> 6 (TC-18 7): NFZ / NAWA minor consents carry phase ON_ARRIVAL; 6 -> 7 (MA3B-C1 rulings 1+2): program.tuition_annual_eur and program.translation_waiver_languages
const PINNED_COMPILER_VERSION = 7;
const PINNED = {
  'golden-wut-bsc-cs-2027.json': 'fe4295951dd0a50d0d35af95d6449cf85ea6ecab95ea802969b0b819911455d3',
  'golden-polimi-msc-cse-2027.json': '495da9dd735a211a3b38b73d183b56c517ef79772797abc3ebdf735ea24041de',
} as const;
type GoldenFile = keyof typeof PINNED;

/** The record's program spec layer, which is what the curator imports as `program_requirements_json`. */
const programRequirements = (file: GoldenFile): Record<string, unknown> => {
  const doc = JSON.parse(readFileSync(goldenPath(file), 'utf8')) as Record<string, unknown>;
  return doc['layer_4_program_season_spec'] as Record<string, unknown>;
};

const PLANS = {
  'golden-wut-bsc-cs-2027.json': await readGoldenPlan(goldenPath('golden-wut-bsc-cs-2027.json')),
  'golden-polimi-msc-cse-2027.json': await readGoldenPlan(goldenPath('golden-polimi-msc-cse-2027.json')),
} as const;

/** The minor consents the REAL golden node of a layer carries (the compile folds them into the payload). */
const consentsOf = (
  file: GoldenFile,
  layer: 'CITY' | 'ORIGIN_EQUIVALENCY' | 'UNIVERSITY',
): MinorConsentFact[] =>
  PLANS[file].nodes
    .filter((n) => n.layer === layer)
    .flatMap((n) => (n.fields['minor_consents_json'] as MinorConsentFact[] | undefined) ?? []);

const sourcesOf = (file: GoldenFile): BlueprintSources => ({
  season: '2027-FALL',
  programId: 'golden:program',
  citizenship: 'AZ',
  diplomaOrigin: 'AZ',
  diplomaType: 'CIS_11YR_ATTESTAT',
  refs: [
    {
      layer: 'PROGRAM_SPEC',
      nodeId: 'golden-spec',
      nodeKey: 'golden:program:2027-FALL',
      version: 1,
      depth: 'DEEP_VERIFIED',
    },
  ],
  country: { rulesPayload: { country_iso2: 'PL' } },
  city: { id: 'city', monthlyLivingMinEur: 300, minorConsents: consentsOf(file, 'CITY') },
  origin: {
    policy: 'DIRECT',
    leadDays: 0,
    ruSectorTranslationExempt: false,
    paperApostilleAccepted: true,
    eApostilleAccepted: true,
    minorConsents: consentsOf(file, 'ORIGIN_EQUIVALENCY'),
    legalization: {},
  },
  university: {
    id: 'u',
    portalUrl: 'https://portal.example/apply',
    sendsEmailNotifications: false,
    primaryPortalType: 'DIRECT',
    creditCardAccepted: true,
    minorConsents: consentsOf(file, 'UNIVERSITY'),
  },
  housing: null,
  spec: {
    degreeLevel: 'BACHELOR',
    instructionLanguage: 'en',
    tuitionAnnualEur: 4000,
    closeAt: '2027-07-15T21:59:00.000Z',
    qualifiedDocsDeadlineAt: null,
    minGpa100: null,
    acceptedPriorFields: { exact: [], adjacent: [] },
    schooling11yrOverride: null,
    predictedGradesAccepted: true,
    requiredEntranceExams: [],
    programRequirements: programRequirements(file),
  },
});

const fingerprintOf = (file: GoldenFile, mutate?: (p: Record<string, unknown>) => void): string => {
  const { payload } = compileBlueprint(sourcesOf(file));
  const copy = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>;
  mutate?.(copy);
  return sha256Hex(canonicalJson(copy));
};

describe('[TC-17 M-1] BLUEPRINT_COMPILER_VERSION is bumped with every change of the compile output', () => {
  it.each(['golden-wut-bsc-cs-2027.json', 'golden-polimi-msc-cse-2027.json'] as const)(
    '%s: compile fingerprint matches the pin',
    (file) => {
      expect(
        {
          version: BLUEPRINT_COMPILER_VERSION,
          fingerprint: fingerprintOf(file),
        },
        'compile output changed: bump BLUEPRINT_COMPILER_VERSION and re-pin',
      ).toEqual({ version: PINNED_COMPILER_VERSION, fingerprint: PINNED[file] });
    },
  );

  it('control: a one-field change of the compile output moves the fingerprint (the guard can fail)', () => {
    const base = fingerprintOf('golden-wut-bsc-cs-2027.json');
    const changed = fingerprintOf('golden-wut-bsc-cs-2027.json', (p) => {
      p['payload_version'] = 2;
    });
    expect(changed).not.toBe(base);
  });
});
