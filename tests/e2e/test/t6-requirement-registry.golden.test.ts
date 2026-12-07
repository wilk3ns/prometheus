import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { extractDocuments } from '../../../apps/core/src/modules/apps/domain/blueprint.js';
import {
  REQUIREMENT_REGISTRY,
  REQUIREMENT_REGISTRY_VERSION,
  registryHandlingOf,
} from '../../../apps/core/src/modules/vault/domain/requirement-registry.js';
import { readGoldenPlan } from '../../../apps/wiki-curator/src/curator/golden-importer.js';
import { goldenPath } from './support/golden.js';

/**
 * [T6-G3][TC-18 3.1 / 3.2] the requirement registry covers every code the two golden programs can ask for (documents and minor
 * consents); a code the registry does not know is UNCLASSIFIED (control: FOO_BAR_DOC injected into a copied golden fails the coverage);
 * the exhaustive table is frozen next to its version.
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

  it('the exhaustive table is frozen with its version (a row change bumps REQUIREMENT_REGISTRY_VERSION and this snapshot together)', () => {
    expect({ version: REQUIREMENT_REGISTRY_VERSION, rows: Object.keys(REQUIREMENT_REGISTRY).length }).toEqual(
      {
        version: 1,
        rows: 33,
      },
    );
    expect(REQUIREMENT_REGISTRY['TRANSCRIPT_OF_RECORDS']).toEqual({
      kind: 'GENERAL_VLM',
      expected: ['TRANSCRIPT', 'DIPLOMA', 'CERTIFICATE'],
    });
    expect(Object.entries(REQUIREMENT_REGISTRY).filter(([, h]) => h.kind === 'PASSPORT')).toHaveLength(2);
  });
});
