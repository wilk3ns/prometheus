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
  previewScreen: 'NOT_APPLICABLE',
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
    handling: handlingOf('TRANSCRIPT_OF_RECORDS'),
    mime: 'application/pdf',
    sizeBytes: 3 * 1_048_576,
    pages: 4,
    framing: 'NOT_APPLICABLE',
    previewScreen: 'CLEAR',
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
    expect(readsPreview(handlingOf('TRANSCRIPT_OF_RECORDS'))).toBe(true);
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

describe('[T6-G3][H-3][CLASS_MISMATCH] a class the slot does not accept, read at >= 0.85, is REJECTED; below 0.85 it parks (TC-18 3.4)', () => {
  const facts = (code: string): DocumentFacts => ({
    handling: handlingOf(code),
    mime: 'application/pdf',
    sizeBytes: 1000,
    pages: 2,
    framing: 'NOT_APPLICABLE',
    previewScreen: 'CLEAR',
    textPresent: false,
  });
  const read = (
    code: string,
    docClass: DocVlmResult['doc_class'],
    confidence = 0.95,
    over: Partial<DocVlmResult> = {},
  ) =>
    judgeWithModel(
      facts(code),
      {},
      APPLICANT,
      vlm({ doc_class: docClass, confidence, mrz_lines: null, ...over }),
      NOW,
    ).verdict;

  // [H7: superseded by H-3 = A] the interim ruling (2026-12-07) parked these for a human (NEEDS_HUMAN_GLANCE); a confident wrong class is now refused
  it('a photo, an empty page or a letter read in a TRANSCRIPT_OF_RECORDS slot at 0.95 is REJECTED CLASS_MISMATCH', () => {
    for (const docClass of ['PHOTO', 'OTHER', 'LETTER'] as const)
      expect(read('TRANSCRIPT_OF_RECORDS', docClass)).toEqual({
        status: 'REJECTED',
        reasons: ['CLASS_MISMATCH'],
      });
  });

  it('the 0.85 boundary: exactly 0.85 rejects; just below, or 0.8, is LOW_CONFIDENCE for a human; a diploma in a RECOMMENDATION_LETTER slot: 0.9 rejects, 0.8 parks', () => {
    expect(read('TRANSCRIPT_OF_RECORDS', 'PHOTO', 0.85)).toEqual({
      status: 'REJECTED',
      reasons: ['CLASS_MISMATCH'],
    });
    expect(read('TRANSCRIPT_OF_RECORDS', 'PHOTO', 0.8499)).toEqual({
      status: 'NEEDS_HUMAN_GLANCE',
      reasons: ['LOW_CONFIDENCE'],
    });
    expect(read('RECOMMENDATION_LETTER', 'DIPLOMA', 0.9)).toEqual({
      status: 'REJECTED',
      reasons: ['CLASS_MISMATCH'],
    });
    expect(read('RECOMMENDATION_LETTER', 'DIPLOMA', 0.8)).toEqual({
      status: 'NEEDS_HUMAN_GLANCE',
      reasons: ['LOW_CONFIDENCE'],
    });
  });

  it('CONTROL: a class the slot accepts validates (a diploma-plus-apostille bundle in HIGH_SCHOOL_CERT_FINAL, a certificate or diploma in a transcript slot); the gate is the `expected` row of the slot, not the class', () => {
    expect(read('HIGH_SCHOOL_CERT_FINAL', 'DIPLOMA').status).toBe('VALIDATED');
    expect(read('HIGH_SCHOOL_CERT_FINAL', 'CERTIFICATE').status).toBe('VALIDATED');
    expect(read('TRANSCRIPT_OF_RECORDS', 'TRANSCRIPT').status).toBe('VALIDATED');
    expect(read('TRANSCRIPT_OF_RECORDS', 'CERTIFICATE').status).toBe('VALIDATED');
    // the same PHOTO class that was refused above validates where the registry says OTHER is acceptable
    expect(read('APP_FEE_PROOF_85_PLN', 'OTHER').status).toBe('VALIDATED');
    expect(read('APP_FEE_PROOF_85_PLN', 'PHOTO').status).toBe('REJECTED');
  });

  it('an identity document read in a general slot stays WRONG_DOCUMENT_TYPE (not CLASS_MISMATCH); a tamper flag still parks an accepted class', () => {
    expect(read('TRANSCRIPT_OF_RECORDS', 'PASSPORT_BIO')).toEqual({
      status: 'REJECTED',
      reasons: ['WRONG_DOCUMENT_TYPE'],
    });
    expect(read('TRANSCRIPT_OF_RECORDS', 'TRANSCRIPT', 0.95, { tamper_flags: ['EDITED_REGION'] })).toEqual({
      status: 'NEEDS_HUMAN_GLANCE',
      reasons: ['TAMPER_FLAGGED'],
    });
  });

  it('[TC-18 2] a general document whose preview the sandbox withheld (ID-1 geometry, MRZ text layer, or none built) is parked, never read by the model; CLEAR proceeds; the screen does not touch other kinds', () => {
    for (const previewScreen of ['ID1_GEOMETRY', 'MRZ_TEXT_LAYER', 'NOT_APPLICABLE'] as const)
      expect(
        judgeBeforeModel({ ...facts('TRANSCRIPT_OF_RECORDS'), previewScreen }, {}),
        previewScreen,
      ).toEqual({ status: 'NEEDS_HUMAN_GLANCE', reasons: ['PREVIEW_WITHHELD_SENSITIVE'] });
    expect(
      judgeBeforeModel({ ...facts('TRANSCRIPT_OF_RECORDS'), previewScreen: 'CLEAR' }, {}),
    ).toBeUndefined();
    // control: a passport has its own mask (NOT_APPLICABLE is its normal value) and a text type has no preview at all
    expect(
      judgeBeforeModel(
        { ...facts('PASSPORT_BIO'), framing: 'TD3_MRZ_BAND', previewScreen: 'NOT_APPLICABLE' },
        {},
      ),
    ).toBeUndefined();
    expect(
      judgeBeforeModel(
        { ...facts('MOTIVATION_LETTER'), previewScreen: 'NOT_APPLICABLE', textPresent: true },
        {},
      ),
    ).toBeUndefined();
  });

  it('[TC-18 3.1] an UNKNOWN code is UNCLASSIFIED (healthLike from the health tokens only); consents, language certificates, health and unknown codes never reach the model: PREVIEW_WITHHELD_SENSITIVE', () => {
    expect(handlingOf('ZZ_UNREGISTERED_SAMPLE')).toEqual({ kind: 'UNCLASSIFIED', healthLike: false });
    expect(handlingOf('ZZ_MEDICAL_SAMPLE')).toEqual({ kind: 'UNCLASSIFIED', healthLike: true });
    for (const code of [
      'ZZ_UNREGISTERED_SAMPLE',
      'ZZ_MEDICAL_SAMPLE',
      'OCCUPATIONAL_MEDICAL_EXAM',
      'NFZ_PARENT_CONSENT',
      'ENGLISH_B2_CERTIFICATE',
    ]) {
      expect(judgeBeforeModel(facts(code), {}), code).toEqual({
        status: 'NEEDS_HUMAN_GLANCE',
        reasons: ['PREVIEW_WITHHELD_SENSITIVE'],
      });
      expect(readsPreview(handlingOf(code)), code).toBe(false);
    }
    // control: a registered general code proceeds to the model
    expect(judgeBeforeModel(facts('TRANSCRIPT_OF_RECORDS'), {})).toBeUndefined();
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
