import { describe, expect, it } from 'vitest';
import {
  PRIOR_DEGREE_DIPLOMA_CODES,
  REQUIREMENT_REGISTRY,
  TRANSLATION_OF_PRIOR_DEGREE_CODES,
} from '../src/modules/requirements/index.js';

/**
 * [T6-M-A4][HUMAN-4][architect M-A4 C1 M-3][carry C-2] the waiver's requirement codes are TYPED by the registry keys (a renamed row is a compile error in
 * `requirements/prior-degree.ts`); this test pins the two facts the types cannot: the diploma slot accepts the DIPLOMA class, and the lists are not empty.
 */
describe('[T6-M-A4][HUMAN-4] the translation-waiver code lists come from the requirement registry leaf', () => {
  it.each([...TRANSLATION_OF_PRIOR_DEGREE_CODES, ...PRIOR_DEGREE_DIPLOMA_CODES])(
    '%s is a key of the registry',
    (code) => {
      expect(Object.hasOwn(REQUIREMENT_REGISTRY, code)).toBe(true);
    },
  );

  it.each([...PRIOR_DEGREE_DIPLOMA_CODES])(
    '%s accepts the DIPLOMA class (its `expected` includes DIPLOMA)',
    (code) => {
      const handling = REQUIREMENT_REGISTRY[code];
      expect(handling.kind).toBe('GENERAL_VLM');
      expect('expected' in handling ? handling.expected : []).toContain('DIPLOMA');
    },
  );

  it('CONTROL: the lists are not empty, and a code that is not in the registry is not a key', () => {
    expect(TRANSLATION_OF_PRIOR_DEGREE_CODES.length).toBeGreaterThan(0);
    expect(PRIOR_DEGREE_DIPLOMA_CODES.length).toBeGreaterThan(0);
    expect(Object.hasOwn(REQUIREMENT_REGISTRY, 'ZZ_NOT_A_ROW')).toBe(false);
  });
});
