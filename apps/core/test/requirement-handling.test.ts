import { describe, expect, it } from 'vitest';
import { handlingOf, sandboxDeclaredType } from '../src/modules/vault/domain/requirement-handling.js';

/** [T5-M-C][TC-15 Q3.1] the pure table: which handling a Wiki requirement code gets, whole-token matching, and the sandbox type invariant. */
const kind = (code: string): string => handlingOf(code).kind;

describe('[TC-15] handlingOf', () => {
  it.each([
    ['PASSPORT', 'PASSPORT'],
    ['PASSPORT_BIO', 'PASSPORT'],
    ['PASSPORT_PHOTO', 'PORTRAIT_PHOTO'],
    ['PHOTO', 'PORTRAIT_PHOTO'],
    ['ALL_ORIGINAL_DOCS_AND_VISA', 'SENSITIVE_WITHHELD'],
    ['RESIDENCE_PERMIT', 'SENSITIVE_WITHHELD'],
    ['NATIONAL_ID_CARD', 'SENSITIVE_WITHHELD'],
    ['STUDENT_ID', 'SENSITIVE_WITHHELD'],
    ['PASSPORT_COPY', 'SENSITIVE_WITHHELD'],
    ['OCCUPATIONAL_MEDICAL_EXAM', 'SENSITIVE_WITHHELD'],
    ['CV_RESUME', 'TEXT'],
    ['MOTIVATION_LETTER', 'TEXT'],
    ['SOP', 'TEXT'],
    ['TRANSCRIPT_OF_RECORDS', 'GENERAL'],
  ])('%s -> %s', (code, expected) => {
    expect(kind(code)).toBe(expected);
  });

  it('GENERAL keeps the interim class map: a transcript slot allows TRANSCRIPT, CERTIFICATE, DIPLOMA', () => {
    expect(handlingOf('TRANSCRIPT_OF_RECORDS')).toEqual({
      kind: 'GENERAL',
      allowed: ['TRANSCRIPT', 'CERTIFICATE', 'DIPLOMA'],
    });
  });

  it('CONTROL: tokens are WHOLE words, not substrings: VIDEO_PRESENTATION, PAID_RECEIPT, VALIDITY_NOTE are GENERAL', () => {
    for (const code of ['VIDEO_PRESENTATION', 'PAID_RECEIPT', 'VALIDITY_NOTE'])
      expect(kind(code)).toBe('GENERAL');
  });

  it('sandboxDeclaredType is PASSPORT_BIO if and only if the handling is PASSPORT; every other code is passed through raw', () => {
    for (const code of [
      'PASSPORT',
      'PASSPORT_BIO',
      'PASSPORT_PHOTO',
      'PASSPORT_COPY',
      'CV_RESUME',
      'TRANSCRIPT_OF_RECORDS',
      'VIDEO_PRESENTATION',
    ]) {
      expect(sandboxDeclaredType(code) === 'PASSPORT_BIO', code).toBe(kind(code) === 'PASSPORT');
      if (kind(code) !== 'PASSPORT') expect(sandboxDeclaredType(code)).toBe(code);
    }
  });
});
