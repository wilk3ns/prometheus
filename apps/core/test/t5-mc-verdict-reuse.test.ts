import { describe, expect, it } from 'vitest';
import { DocumentReasonCode } from '@prometheus/contracts';
import { isReusableReason, reusableVerdict } from '../src/modules/vault/domain/verdict-reuse.js';
import type { Handling } from '../src/modules/vault/domain/requirement-handling.js';

/**
 * [T5-M-C][TC-16 HIGH-1] which prior verdict on the same bytes may be reused at $0. A VALIDATED reuse is NOT tied to
 * REQUIREMENT_REGISTRY_VERSION (documented in verdict-reuse.ts): a registry change is a governance PR that bumps the version.
 */
const PASSPORT: Handling = { kind: 'PASSPORT' };
const GENERAL: Handling = { kind: 'GENERAL_VLM', expected: ['TRANSCRIPT'] };
const AS_OF = new Date('2026-12-07T00:00:00Z');
const CONTENT = [
  'WRONG_DOCUMENT_TYPE',
  'UNSUPPORTED_DOCUMENT_TYPE_DOMESTIC_ID',
  'MRZ_UNREADABLE',
  'MRZ_CHECK_DIGIT_FAILED',
  'LOW_CONFIDENCE',
  'TAMPER_FLAGGED',
];

describe('[T5-M-C][TC-16 HIGH-1] verdict reuse', () => {
  it.each(DocumentReasonCode.options)(
    'reason %s: reusable only when it is a statement about the bytes',
    (code) => {
      expect(isReusableReason(code)).toBe(CONTENT.includes(code));
    },
  );
  it('a REJECTED / GLANCE verdict with a content reason is reused; any transient reason in the set blocks the reuse', () => {
    const reuse = reusableVerdict(
      { status: 'REJECTED', reasons: ['WRONG_DOCUMENT_TYPE'], expiresOn: null },
      GENERAL,
      {},
      AS_OF,
    );
    expect(reuse).toEqual({ status: 'REJECTED', reasons: ['WRONG_DOCUMENT_TYPE'] });
    for (const transient of [
      'VLM_UNAVAILABLE',
      'INPUT_SHA256_MISMATCH',
      'APPLICANT_PROFILE_INCOMPLETE',
      'MRZ_DOB_MISMATCH',
    ] as const) {
      expect(
        reusableVerdict(
          { status: 'NEEDS_HUMAN_GLANCE', reasons: [transient], expiresOn: null },
          GENERAL,
          {},
          AS_OF,
        ),
      ).toBeUndefined();
      expect(
        reusableVerdict(
          { status: 'NEEDS_HUMAN_GLANCE', reasons: ['LOW_CONFIDENCE', transient], expiresOn: null },
          GENERAL,
          {},
          AS_OF,
        ),
      ).toBeUndefined();
    }
  });
  // [H7: superseded by TC-22 TQ1 / H-3] CLASS_MISMATCH used to be a content statement; it now depends on the slot's registry row
  it('[H-3] a prior CLASS_MISMATCH rejection is NOT reused: a registry change must be able to clear it', () => {
    expect(isReusableReason('CLASS_MISMATCH')).toBe(false);
    expect(
      reusableVerdict(
        { status: 'REJECTED', reasons: ['CLASS_MISMATCH'], expiresOn: null },
        GENERAL,
        {},
        AS_OF,
      ),
    ).toBeUndefined();
  });
  it('a verdict without reasons is never reused', () => {
    expect(
      reusableVerdict({ status: 'REJECTED', reasons: [], expiresOn: null }, GENERAL, {}, AS_OF),
    ).toBeUndefined();
  });
  it('a VALIDATED passport is re-checked against the slot validity and today; other VALIDATED documents are reused', () => {
    const prior = (expiresOn: string | null) => ({ status: 'VALIDATED' as const, reasons: [], expiresOn });
    expect(reusableVerdict(prior('2032-01-01'), PASSPORT, { min_validity_months: 6 }, AS_OF)?.status).toBe(
      'VALIDATED',
    );
    expect(reusableVerdict(prior('2027-03-01'), PASSPORT, { min_validity_months: 6 }, AS_OF)).toBeUndefined(); // control: too close now
    expect(reusableVerdict(prior(null), PASSPORT, {}, AS_OF)).toBeUndefined();
    expect(reusableVerdict(prior(null), GENERAL, {}, AS_OF)?.status).toBe('VALIDATED');
  });
});
