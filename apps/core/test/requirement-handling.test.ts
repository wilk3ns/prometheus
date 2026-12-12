import { describe, expect, it } from 'vitest';
import {
  handlingOf,
  isAdminArt9Locked,
  isHealthLike,
  readsPreview,
  sandboxDeclaredType,
} from '../src/modules/vault/domain/requirement-handling.js';
import { REQUIREMENT_REGISTRY } from '../src/modules/requirements/index.js';

/**
 * [T6-G3][TC-18 3.1][TC-22 TQ1] the handling of a Wiki requirement code comes from the REGISTRY (an exhaustive table), never from a
 * token guess; a code it does not know is UNCLASSIFIED; the sandbox type invariant holds.
 */
const kind = (code: string): string => handlingOf(code).kind;

describe('[TC-18 3.1] handlingOf over the registry', () => {
  it.each([
    ['PASSPORT', 'PASSPORT'],
    ['PASSPORT_BIO', 'PASSPORT'],
    ['PASSPORT_PHOTO', 'PORTRAIT_PHOTO'],
    ['PHOTO', 'PORTRAIT_PHOTO'],
    ['STUDENT_PHOTO', 'PORTRAIT_PHOTO'],
    ['CV_RESUME', 'TEXT'],
    ['MOTIVATION_LETTER', 'TEXT'],
    ['SOP', 'TEXT'],
    ['TRANSCRIPT_OF_RECORDS', 'GENERAL_VLM'],
    ['HIGH_SCHOOL_CERT_FINAL', 'GENERAL_VLM'],
    ['APP_FEE_PROOF_85_PLN', 'GENERAL_VLM'],
    ['ALL_ORIGINAL_DOCS_AND_VISA', 'HUMAN_ONLY'],
    ['ENGLISH_B2_CERTIFICATE', 'HUMAN_ONLY'],
    ['MINOR_PARENTAL_CONSENT_WUT', 'HUMAN_ONLY'],
    ['OCCUPATIONAL_MEDICAL_EXAM', 'HEALTH_ART9'],
    ['VACCINATION_RECORD', 'HEALTH_ART9'],
  ])('%s -> %s', (code, expected) => {
    expect(kind(code)).toBe(expected);
  });

  it('a general slot carries the classes it accepts (H-2), and they are the registry row', () => {
    expect(handlingOf('TRANSCRIPT_OF_RECORDS')).toEqual({
      kind: 'GENERAL_VLM',
      expected: ['TRANSCRIPT', 'DIPLOMA', 'CERTIFICATE'],
    });
    expect(handlingOf('RECOMMENDATION_LETTER')).toEqual({ kind: 'GENERAL_VLM', expected: ['LETTER'] });
  });

  // [H7: superseded by TC-18 3.1] the identity-token heuristic (RESIDENCE_PERMIT, NATIONAL_ID_CARD, STUDENT_ID, PASSPORT_COPY ->
  // SENSITIVE_WITHHELD) and the whole-word GENERAL fallback are gone: an unknown code is UNCLASSIFIED whatever its words
  it.each([
    'RESIDENCE_PERMIT',
    'NATIONAL_ID_CARD',
    'STUDENT_ID',
    'PASSPORT_COPY',
    'VIDEO_PRESENTATION',
    'PAID_RECEIPT',
    'ZZ_UNREGISTERED_SAMPLE',
  ])('unknown code %s is UNCLASSIFIED and not health-like (identity words decide nothing)', (code) => {
    expect(handlingOf(code)).toEqual({ kind: 'UNCLASSIFIED', healthLike: false });
    expect(readsPreview(handlingOf(code))).toBe(false);
  });

  it('health-like only from whole health tokens; UNCLASSIFIED + health-like is treated as health, an archive or a tab is not', () => {
    for (const code of [
      'ZZ_MEDICAL_SAMPLE',
      'STUDENT_HEALTH_FORM',
      'HIV_TEST',
      'TB_SCREENING',
      'DISABILITY_PROOF',
    ])
      expect(handlingOf(code), code).toEqual({ kind: 'UNCLASSIFIED', healthLike: true });
    for (const code of ['ARCHIVE_COPY', 'TABLE_OF_CONTENTS', 'HIVE_PHOTO'])
      expect(handlingOf(code), code).toEqual({ kind: 'UNCLASSIFIED', healthLike: false });
    expect(isHealthLike(handlingOf('OCCUPATIONAL_MEDICAL_EXAM'))).toBe(true);
    expect(isHealthLike(handlingOf('ZZ_MEDICAL_SAMPLE'))).toBe(true);
    expect(isHealthLike(handlingOf('ZZ_UNREGISTERED_SAMPLE'))).toBe(false);
    expect(isHealthLike(handlingOf('NFZ_PARENT_CONSENT'))).toBe(false);
    // [reviewer M-8] the admin plane's lock fails closed: an UNCLASSIFIED code is locked like health data (the failing control is the model firewall's own answer above: false)
    expect(isAdminArt9Locked(handlingOf('ZZ_UNREGISTERED_SAMPLE'))).toBe(true);
    expect(isAdminArt9Locked(handlingOf('ZZ_MEDICAL_SAMPLE'))).toBe(true);
    expect(isAdminArt9Locked(handlingOf('NFZ_PARENT_CONSENT'))).toBe(false);
  });

  it('only a passport and a general document read a preview (control: no other registered kind does)', () => {
    for (const [code, h] of Object.entries(REQUIREMENT_REGISTRY))
      expect(readsPreview(h), code).toBe(h.kind === 'PASSPORT' || h.kind === 'GENERAL_VLM');
  });

  it('sandboxDeclaredType is PASSPORT_BIO if and only if the handling is PASSPORT; every other code is passed through raw', () => {
    for (const code of [...Object.keys(REQUIREMENT_REGISTRY), 'ZZ_UNREGISTERED_SAMPLE', 'PASSPORT_COPY']) {
      expect(sandboxDeclaredType(code, handlingOf(code)) === 'PASSPORT_BIO', code).toBe(
        kind(code) === 'PASSPORT',
      );
      if (kind(code) !== 'PASSPORT') expect(sandboxDeclaredType(code, handlingOf(code))).toBe(code);
    }
  });
});
