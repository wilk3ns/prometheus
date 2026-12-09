import { describe, expect, it } from 'vitest';
import {
  PRIOR_DEGREE_DIPLOMA_CODES,
  TRANSLATION_OF_PRIOR_DEGREE_CODES,
} from '../src/modules/apps/domain/translation-waiver.js';
import { REQUIREMENT_REGISTRY } from '../src/modules/vault/domain/requirement-registry.js';

/**
 * [T6-M-A4][HUMAN-4][architect M-A4 C1 M-3] The apps module duplicates two requirement-code lists (it cannot import the vault registry without
 * closing a module cycle). This fitness test anchors both to the registry, so a renamed or removed row fails here instead of silently turning
 * the PoliMi waiver off (carry C-2 removes the duplication).
 */
describe('[T6-M-A4][HUMAN-4] the translation-waiver code lists are anchored to the vault requirement registry', () => {
  const keys = new Set(Object.keys(REQUIREMENT_REGISTRY));

  it.each([...TRANSLATION_OF_PRIOR_DEGREE_CODES, ...PRIOR_DEGREE_DIPLOMA_CODES])(
    '%s is a key of the registry',
    (code) => {
      expect(keys.has(code)).toBe(true);
    },
  );

  it.each([...PRIOR_DEGREE_DIPLOMA_CODES])(
    '%s accepts the DIPLOMA class (its `expected` includes DIPLOMA)',
    (code) => {
      const handling = REQUIREMENT_REGISTRY[code as keyof typeof REQUIREMENT_REGISTRY];
      expect(handling.kind).toBe('GENERAL_VLM');
      expect('expected' in handling ? handling.expected : []).toContain('DIPLOMA');
    },
  );

  it('CONTROL: the lists are not empty, and a code that is not in the registry would be caught', () => {
    expect(TRANSLATION_OF_PRIOR_DEGREE_CODES.length).toBeGreaterThan(0);
    expect(PRIOR_DEGREE_DIPLOMA_CODES.length).toBeGreaterThan(0);
    expect(keys.has('ZZ_NOT_A_ROW')).toBe(false);
  });
});
