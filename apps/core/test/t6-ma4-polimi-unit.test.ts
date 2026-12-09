import { describe, expect, it } from 'vitest';
import {
  languageCodeOf,
  listedWaiverLanguagesOf,
  translationWaiverApplies,
} from '../src/modules/apps/domain/translation-waiver.js';

/** [T6-M-A4][HUMAN-4] the pure PoliMi translation waiver rule. */
describe('[HUMAN-4] translationWaiverApplies: conjunctive and fail-closed', () => {
  const ok = {
    listedLanguages: ['it', 'en', 'fr', 'es'],
    profileLanguage: 'en',
    diplomaLanguages: ['en'],
  } as const;
  it.each<[string, Parameters<typeof translationWaiverApplies>[0], boolean]>([
    ['profile en + a VALIDATED diploma that says en, en listed -> waived', ok, true],
    ['two diplomas both en -> waived', { ...ok, diplomaLanguages: ['en', 'en'] }, true],
    [
      'a diploma that states nothing next to one that says en -> waived (null is silence, not a contradiction)',
      { ...ok, diplomaLanguages: [null, 'en'] },
      true,
    ],
    ['CONTROL: profile ru, diploma en -> not waived', { ...ok, profileLanguage: 'ru' }, false],
    ['CONTROL: profile en, diploma it -> not waived', { ...ok, diplomaLanguages: ['it'] }, false],
    [
      'CONTROL: profile en, diploma states nothing -> not waived (the model alone is not enough, and neither is the profile)',
      { ...ok, diplomaLanguages: [null] },
      false,
    ],
    ['CONTROL: profile en, no diploma at all -> not waived', { ...ok, diplomaLanguages: [] }, false],
    [
      'CONTROL: one diploma says en, another says it -> not waived (a contradiction)',
      { ...ok, diplomaLanguages: ['en', 'it'] },
      false,
    ],
    ['CONTROL: the programme lists none (WUT) -> not waived', { ...ok, listedLanguages: [] }, false],
    ['CONTROL: en is not listed -> not waived', { ...ok, listedLanguages: ['it', 'fr'] }, false],
    ['CONTROL: no profile language -> not waived', { ...ok, profileLanguage: null }, false],
  ])('%s', (_n, facts, expected) => {
    expect(translationWaiverApplies(facts)).toBe(expected);
  });
  it('the stored list and codes are re-read defensively', () => {
    expect(listedWaiverLanguagesOf(['en', 'it'])).toEqual(['en', 'it']);
    for (const bad of [null, 'en', ['EN'], ['en', 5], new Array(11).fill('en') as string[], { 0: 'en' }])
      expect(listedWaiverLanguagesOf(bad)).toEqual([]);
    expect([
      languageCodeOf('en'),
      languageCodeOf('EN'),
      languageCodeOf('eng'),
      languageCodeOf(null),
      languageCodeOf(5),
    ]).toEqual(['en', null, null, null, null]);
  });
});
