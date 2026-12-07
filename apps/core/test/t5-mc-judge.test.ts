import { describe, expect, it } from 'vitest';
import type { DocVlmResult } from '@prometheus/contracts';
import {
  judgeBeforeModel,
  judgeWithModel,
  type ApplicantFacts,
  type DocumentFacts,
  type VlmOutcome,
} from '../src/modules/vault/domain/document-judge.js';
import {
  DOC_VLM_PER_APPLICANT,
  DOC_VLM_PER_SLOT_GROUP,
  ESSAY_PER_APPLICANT,
  ESSAY_PER_APPLICATION,
  decideMeter,
} from '../src/modules/vault/domain/metering.js';
import { handlingOf, readsPreview } from '../src/modules/vault/domain/requirement-handling.js';
import { GOOD, td3Lines } from './support/passport-fixtures.js';

/**
 * [T5-M-C][gate 6] the deterministic judge: TD1 / ID-1 / NATIONAL_ID refused 100% by code, the 5 check digits, the date of birth,
 * the expiry, the name, the confidence and tamper gates, and the caps. A model output is an INPUT to these rules.
 */
const NOW = new Date('2026-12-06T00:00:00Z');
const APPLICANT: ApplicantFacts = { dob: '1999-05-04', fullNameLatin: 'Mammadov Elchin' };
const passport: DocumentFacts = {
  handling: handlingOf('PASSPORT_BIO'),
  mime: 'application/pdf',
  sizeBytes: 1000,
  pages: 1,
  framing: 'TD3_MRZ_BAND',
  textPresent: false,
};
const vlm = (over: Partial<DocVlmResult> = {}): VlmOutcome => ({
  kind: 'RESULT',
  result: {
    doc_class: 'PASSPORT_BIO',
    confidence: 0.97,
    tamper_flags: [],
    mrz_lines: td3Lines(GOOD),
    printed_name_latin: null,
    expiry_date: null,
    ...over,
  },
});
const judge = (v: VlmOutcome, applicant = APPLICANT, constraints = {}, doc = passport) =>
  judgeWithModel(doc, constraints, applicant, v, NOW);

describe('[T5-M-C][gate 6] PASSPORT_BIO', () => {
  it('a valid TD3 whose DOB, expiry and name match is VALIDATED, and exposes the fraud keys (issuer, number) but never the zone', () => {
    const j = judge(vlm());
    expect(j.verdict).toEqual({ status: 'VALIDATED', reasons: [], expiresOn: '2032-01-01' });
    expect(j.passport).toEqual({ issuer: 'AZE', documentNumber: 'C12345678' });
  });

  it.each([
    [
      'a 3 x 30 ID card zone (IDAZE)',
      {
        mrz_lines: [
          'IDAZEAZE1234567<<<<<<<<<<<<<<<',
          '9905044M3201019AZE<<<<<<<<<<<2',
          'MAMMADOV<<ELCHIN<<<<<<<<<<<<<<',
        ],
      },
    ],
    ['the model calling it a NATIONAL_ID with a clean TD3 zone', { doc_class: 'NATIONAL_ID' as const }],
  ])('%s is REJECTED UNSUPPORTED_DOCUMENT_TYPE_DOMESTIC_ID, 100% by code', (_n, over) => {
    expect(judge(vlm(over)).verdict).toEqual({
      status: 'REJECTED',
      reasons: ['UNSUPPORTED_DOCUMENT_TYPE_DOMESTIC_ID'],
    });
  });

  it('an ID-1 page is refused by GEOMETRY before any model: judgeBeforeModel answers and no vision is needed', () => {
    expect(judgeBeforeModel({ ...passport, framing: 'ID1' }, {})).toEqual({
      status: 'REJECTED',
      reasons: ['UNSUPPORTED_DOCUMENT_TYPE_DOMESTIC_ID'],
    });
    expect(judgeBeforeModel({ ...passport, framing: 'OTHER' }, {})).toEqual({
      status: 'NEEDS_HUMAN_GLANCE',
      reasons: ['PREVIEW_WITHHELD_FRAMING'],
    });
    expect(judgeBeforeModel(passport, {})).toBeUndefined();
  });

  it('a corrupted check digit parks for a human (a transcription error is not proof of forgery); an unreadable zone too', () => {
    const lines = td3Lines(GOOD);
    const bad = [lines[0] as string, `${(lines[1] as string).slice(0, 9)}0${(lines[1] as string).slice(10)}`];
    expect(judge(vlm({ mrz_lines: bad })).verdict).toEqual({
      status: 'NEEDS_HUMAN_GLANCE',
      reasons: ['MRZ_CHECK_DIGIT_FAILED'],
    });
    expect(judge(vlm({ mrz_lines: null })).verdict).toEqual({
      status: 'NEEDS_HUMAN_GLANCE',
      reasons: ['MRZ_UNREADABLE'],
    });
    expect(judge(vlm({ mrz_lines: ['P<AZE', 'short'] })).verdict).toEqual({
      status: 'NEEDS_HUMAN_GLANCE',
      reasons: ['MRZ_UNREADABLE'],
    });
  });

  it("a date of birth that is not the applicant's is REJECTED; a missing profile parks", () => {
    expect(judge(vlm(), { ...APPLICANT, dob: '1999-05-05' }).verdict).toEqual({
      status: 'REJECTED',
      reasons: ['MRZ_DOB_MISMATCH'],
    });
    expect(judge(vlm(), { dob: null, fullNameLatin: null }).verdict).toEqual({
      status: 'NEEDS_HUMAN_GLANCE',
      reasons: ['APPLICANT_PROFILE_INCOMPLETE'],
    });
  });

  it('expiry: min_validity_months decides (inclusive), an expired passport is REJECTED even with no constraint', () => {
    const near = td3Lines({ ...GOOD, expiry: '270606' });
    expect(judge(vlm({ mrz_lines: near }), APPLICANT, { min_validity_months: 6 }).verdict.status).toBe(
      'VALIDATED',
    ); // 2027-06-06 >= 2026-12-06 + 6 months
    expect(judge(vlm({ mrz_lines: near }), APPLICANT, { min_validity_months: 7 }).verdict).toEqual({
      status: 'REJECTED',
      reasons: ['PASSPORT_VALIDITY_TOO_SHORT'],
    });
    expect(judge(vlm({ mrz_lines: td3Lines({ ...GOOD, expiry: '250101' }) })).verdict).toEqual({
      status: 'REJECTED',
      reasons: ['PASSPORT_VALIDITY_TOO_SHORT'],
    });
  });

  it('name match (AZ / RU / TR folding) parks on mismatch; confidence below 0.85 and any tamper flag park', () => {
    expect(judge(vlm(), { ...APPLICANT, fullNameLatin: 'Aliyev Farid' }).verdict).toEqual({
      status: 'NEEDS_HUMAN_GLANCE',
      reasons: ['NAME_MISMATCH'],
    });
    expect(judge(vlm({ confidence: 0.84 })).verdict).toEqual({
      status: 'NEEDS_HUMAN_GLANCE',
      reasons: ['LOW_CONFIDENCE'],
    });
    expect(judge(vlm({ confidence: 0.85 })).verdict.status).toBe('VALIDATED');
    expect(judge(vlm({ tamper_flags: ['EDITED_REGION'] })).verdict).toEqual({
      status: 'NEEDS_HUMAN_GLANCE',
      reasons: ['TAMPER_FLAGGED'],
    });
  });

  it('a clean zone on a page the model calls a TRANSCRIPT is a wrong document (confident) or a glance (not)', () => {
    expect(judge(vlm({ doc_class: 'TRANSCRIPT' })).verdict).toEqual({
      status: 'REJECTED',
      reasons: ['WRONG_DOCUMENT_TYPE'],
    });
    expect(judge(vlm({ doc_class: 'TRANSCRIPT', confidence: 0.5 })).verdict.status).toBe(
      'NEEDS_HUMAN_GLANCE',
    );
  });

  it('model trouble of any kind is a glance, never a rejection and never a validation', () => {
    for (const reason of [
      'VLM_UNAVAILABLE',
      'VLM_OUTPUT_INVALID',
      'VLM_SLOT_CAP_REACHED',
      'VLM_APPLICANT_CAP_REACHED',
    ] as const)
      expect(judge({ kind: 'UNAVAILABLE', reason }).verdict).toEqual({
        status: 'NEEDS_HUMAN_GLANCE',
        reasons: [reason],
      });
  });
});

describe('[T5-M-C] other documents and limits', () => {
  const transcript: DocumentFacts = {
    handling: handlingOf('TRANSCRIPT'),
    mime: 'application/pdf',
    sizeBytes: 3 * 1_048_576,
    pages: 4,
    framing: 'NOT_APPLICABLE',
    textPresent: false,
  };
  it('slot limits are enforced before the model is paid: format, size, pages', () => {
    expect(judgeBeforeModel(transcript, { formats: ['JPEG'] })).toEqual({
      status: 'REJECTED',
      reasons: ['FORMAT_NOT_ACCEPTED'],
    });
    expect(judgeBeforeModel(transcript, { max_mb: 2 })).toEqual({
      status: 'REJECTED',
      reasons: ['CONSTRAINT_VIOLATION'],
    });
    expect(judgeBeforeModel(transcript, { max_pages: 3 })).toEqual({
      status: 'REJECTED',
      reasons: ['CONSTRAINT_VIOLATION'],
    });
    expect(judgeBeforeModel(transcript, { formats: ['PDF'], max_mb: 3, max_pages: 4 })).toBeUndefined();
  });

  it('an identity document in a non-passport slot is never kept there; a clean transcript validates with its expiry', () => {
    expect(judge(vlm({ doc_class: 'NATIONAL_ID' }), APPLICANT, {}, transcript).verdict).toEqual({
      status: 'REJECTED',
      reasons: ['WRONG_DOCUMENT_TYPE'],
    });
    const ok = judge(
      vlm({ doc_class: 'TRANSCRIPT', mrz_lines: null, expiry_date: '2030-01-01' }),
      APPLICANT,
      {},
      transcript,
    );
    expect(ok.verdict).toEqual({ status: 'VALIDATED', reasons: [], expiresOn: '2030-01-01' });
    expect(ok.passport).toBeNull();
  });

  it('text types (CV, letters) never reach the vision model; an empty extraction parks', () => {
    expect(readsPreview(handlingOf('MOTIVATION_LETTER'))).toBe(false);
    expect(readsPreview(handlingOf('SOP'))).toBe(false);
    expect(readsPreview(handlingOf('TRANSCRIPT'))).toBe(true);
    const essay: DocumentFacts = {
      ...transcript,
      handling: handlingOf('MOTIVATION_LETTER'),
      textPresent: false,
    };
    expect(judgeBeforeModel(essay, {})).toEqual({
      status: 'NEEDS_HUMAN_GLANCE',
      reasons: ['PDF_UNPARSABLE'],
    });
    expect(judgeBeforeModel({ ...essay, textPresent: true }, {})).toBeUndefined();
  });
});

describe('[T5-M-C][reviewer M-1][CLASS_MISMATCH] a class the requirement code does not allow parks for a human; it never rejects', () => {
  const transcript: DocumentFacts = {
    handling: handlingOf('TRANSCRIPT'),
    mime: 'application/pdf',
    sizeBytes: 1000,
    pages: 2,
    framing: 'NOT_APPLICABLE',
    textPresent: false,
  };
  const read = (docClass: DocVlmResult['doc_class'], over: Partial<DocumentFacts> = {}) =>
    judgeWithModel(
      { ...transcript, ...over },
      {},
      APPLICANT,
      vlm({ doc_class: docClass, mrz_lines: null }),
      NOW,
    ).verdict;

  it('a photo or an empty page read in a TRANSCRIPT slot is NEEDS_HUMAN_GLANCE CLASS_MISMATCH', () => {
    for (const docClass of ['PHOTO', 'OTHER', 'LETTER'] as const)
      expect(read(docClass)).toEqual({ status: 'NEEDS_HUMAN_GLANCE', reasons: ['CLASS_MISMATCH'] });
  });

  it('CONTROL: an allowed class validates in the same slot; a code outside the map is not gated', () => {
    expect(read('TRANSCRIPT').status).toBe('VALIDATED');
    expect(read('CERTIFICATE').status).toBe('VALIDATED');
    expect(read('PHOTO', { handling: handlingOf('PORTFOLIO_SAMPLE') }).status).toBe('VALIDATED');
    expect(handlingOf('TRANSCRIPT_FINAL')).toEqual({
      kind: 'GENERAL',
      allowed: ['TRANSCRIPT', 'CERTIFICATE', 'DIPLOMA'],
    });
    expect(handlingOf('PORTFOLIO_SAMPLE')).toEqual({ kind: 'GENERAL', allowed: undefined });
  });
});

describe('[T5-M-C][gate 6/7] metering decision', () => {
  const counts = { slot: 0, application: 0, applicant: 0, already: false };
  it('caps: 5 vision calls per slot group, 20 per applicant ($0.50 / $0.025); 8 reviews per application, 25 per applicant ($0.50 / $0.020)', () => {
    expect([
      DOC_VLM_PER_SLOT_GROUP,
      DOC_VLM_PER_APPLICANT,
      ESSAY_PER_APPLICATION,
      ESSAY_PER_APPLICANT,
    ]).toEqual([5, 20, 8, 25]);
    expect(decideMeter('DOC_VLM', { ...counts, slot: 4 })).toBe('OK');
    expect(decideMeter('DOC_VLM', { ...counts, slot: 5 })).toBe('SLOT_CAP'); // the 6th
    expect(decideMeter('DOC_VLM', { ...counts, applicant: 20 })).toBe('APPLICANT_CAP');
    expect(decideMeter('ESSAY_REVIEW', { ...counts, application: 8 })).toBe('APPLICATION_CAP');
    expect(decideMeter('ESSAY_REVIEW', { ...counts, applicant: 25 })).toBe('APPLICANT_CAP');
    expect(decideMeter('ESSAY_REVIEW', { ...counts, application: 7, applicant: 24 })).toBe('OK');
  });
  it('a replayed step whose marker exists is never refused, even past the cap (retries cannot be double-counted or starved)', () => {
    expect(decideMeter('DOC_VLM', { ...counts, slot: 9, applicant: 99, already: true })).toBe(
      'ALREADY_METERED',
    );
  });
});
