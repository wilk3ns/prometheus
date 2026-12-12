import type {
  DocVlmResult,
  DocumentReasonCode,
  DocumentMime,
  PreviewFraming,
  PreviewScreen,
} from '@prometheus/contracts';
import {
  allChecksPass,
  classifyMrz,
  dobMatches,
  expiryOf,
  normalizeMrzLines,
  parseTd3,
  validForMonths,
} from './mrz.js';
import { nameMatchesZone } from './transliteration.js';
import type { Handling } from './requirement-handling.js';

/**
 * The deterministic judge of an uploaded document (ENG-T5 5.2). The sandbox MEASURES, the model only READS, and this file
 * DECIDES: a model output is an input here, never a verdict. Pure: no clock, no I/O, no model.
 *
 * Verdicts: `REJECTED` is for what code can prove (a domestic ID card where a passport is due, a date of birth that is not the
 * applicant's, a passport that expires too soon, a limit exceeded, a document confidently read as a class the slot does not accept); `NEEDS_HUMAN_GLANCE` is for what code cannot prove
 * (an unreadable zone, a failed check digit, a name that does not fold to the zone, low confidence, a tamper flag, any model
 * trouble); `VALIDATED` only when every check passed.
 */
export const MIN_CLASS_CONFIDENCE = 0.85;

export type Verdict =
  | { readonly status: 'VALIDATED'; readonly reasons: readonly []; readonly expiresOn: string | null }
  | { readonly status: 'REJECTED' | 'NEEDS_HUMAN_GLANCE'; readonly reasons: readonly DocumentReasonCode[] };

export interface DocumentFacts {
  /** How the slot's requirement code is handled (`handlingOf`); the raw Wiki code never reaches the judge. */
  readonly handling: Handling;
  readonly mime: DocumentMime;
  readonly sizeBytes: number;
  readonly pages: number;
  readonly framing: PreviewFraming;
  /** The sandbox's pre-screen of the preview it was asked for (TC-18 2): anything but `CLEAR` means no preview exists for a general document. */
  readonly previewScreen: PreviewScreen;
  /** The sandbox extracted non-blank text. The text itself never travels through the judge (nor a durable step output). */
  readonly textPresent: boolean;
}

/** The slot group's strictest limits as far as the judge applies them (`DocumentConstraints`). */
export interface JudgeConstraints {
  readonly max_mb?: number | undefined;
  readonly max_pages?: number | undefined;
  readonly formats?: readonly ('PDF' | 'JPEG' | 'PNG')[] | undefined;
  readonly min_validity_months?: number | undefined;
}

export interface ApplicantFacts {
  /** `YYYY-MM-DD` or null while the profile has none. */
  readonly dob: string | null;
  readonly fullNameLatin: string | null;
}

const FORMAT: Readonly<Record<DocumentMime, 'PDF' | 'JPEG' | 'PNG'>> = {
  'application/pdf': 'PDF',
  'image/jpeg': 'JPEG',
  'image/png': 'PNG',
};

const reject = (...reasons: DocumentReasonCode[]): Verdict => ({ status: 'REJECTED', reasons });
const glance = (...reasons: DocumentReasonCode[]): Verdict => ({ status: 'NEEDS_HUMAN_GLANCE', reasons });

/**
 * Everything decidable BEFORE a model is paid: limits of the slot, and the framing of a passport page. `undefined` = go on.
 */
export function judgeBeforeModel(doc: DocumentFacts, constraints: JudgeConstraints): Verdict | undefined {
  if (constraints.formats !== undefined && !constraints.formats.includes(FORMAT[doc.mime]))
    return reject('FORMAT_NOT_ACCEPTED');
  if (constraints.max_mb !== undefined && doc.sizeBytes > constraints.max_mb * 1_048_576)
    return reject('CONSTRAINT_VIOLATION');
  if (constraints.max_pages !== undefined && doc.pages > constraints.max_pages)
    return reject('CONSTRAINT_VIOLATION');
  if (doc.handling.kind === 'PASSPORT') {
    // an ID-1 card on a passport slot is a domestic ID: refused by geometry, before any model call
    if (doc.framing === 'ID1') return reject('UNSUPPORTED_DOCUMENT_TYPE_DOMESTIC_ID');
    if (doc.framing === 'OTHER') return glance('PREVIEW_WITHHELD_FRAMING');
  }
  // a general document whose preview the sandbox withheld (an ID-1 shaped page, a machine readable zone in the text layer) is never
  // read by the model: a person decides
  if (doc.handling.kind === 'GENERAL_VLM' && doc.previewScreen !== 'CLEAR')
    return glance('PREVIEW_WITHHELD_SENSITIVE');
  if (doc.handling.kind === 'TEXT' && !doc.textPresent) return glance('PDF_UNPARSABLE');
  // consents, language certificates (a portrait), health data and every code the registry does not know: the model never sees them; a
  // person decides (TC-18 3.1)
  if (
    doc.handling.kind === 'HUMAN_ONLY' ||
    doc.handling.kind === 'HEALTH_ART9' ||
    doc.handling.kind === 'UNCLASSIFIED'
  )
    return glance('PREVIEW_WITHHELD_SENSITIVE');
  // a portrait photo is judged by code alone: one page, within the slot limits (checked above); no model, no preview
  if (doc.handling.kind === 'PORTRAIT_PHOTO')
    return doc.pages === 1
      ? { status: 'VALIDATED', reasons: [], expiresOn: null }
      : glance('PREVIEW_WITHHELD_SENSITIVE');
  return undefined;
}

export type VlmOutcome =
  | { readonly kind: 'RESULT'; readonly result: DocVlmResult }
  | {
      readonly kind: 'UNAVAILABLE';
      readonly reason:
        'VLM_UNAVAILABLE' | 'VLM_OUTPUT_INVALID' | 'VLM_SLOT_CAP_REACHED' | 'VLM_APPLICANT_CAP_REACHED';
    };

export interface PassportFacts {
  readonly issuer: string;
  readonly documentNumber: string;
}

export interface Judgement {
  readonly verdict: Verdict;
  /** Set only for a fully validated passport: what the fraud check keys on (the raw zone is never kept). */
  readonly passport: PassportFacts | null;
}

/** The verdict once the model has spoken (or could not). */
export function judgeWithModel(
  doc: DocumentFacts,
  constraints: JudgeConstraints,
  applicant: ApplicantFacts,
  vlm: VlmOutcome,
  asOf: Date,
): Judgement {
  const none = (verdict: Verdict): Judgement => ({ verdict, passport: null });
  if (vlm.kind === 'UNAVAILABLE') return none(glance(vlm.reason));
  const r = vlm.result;
  if (doc.handling.kind === 'PASSPORT') return judgePassport(r, constraints, applicant, asOf);
  if (r.doc_class === 'PASSPORT_BIO' || r.doc_class === 'NATIONAL_ID') {
    // an identity document in a slot that is not the passport slot is not kept there (it would sit in a PII slot of the wrong kind)
    return none(
      r.confidence >= MIN_CLASS_CONFIDENCE ? reject('WRONG_DOCUMENT_TYPE') : glance('LOW_CONFIDENCE'),
    );
  }
  if (r.confidence < MIN_CLASS_CONFIDENCE) return none(glance('LOW_CONFIDENCE'));
  // H-3: a document the model read CONFIDENTLY as a class the slot does not accept is a wrong upload, not a doubt (a confidence below
  // MIN_CLASS_CONFIDENCE was parked above). `expected` never entered the prompt: the model is blind to it.
  if (doc.handling.kind === 'GENERAL_VLM' && !doc.handling.expected.includes(r.doc_class))
    return none(reject('CLASS_MISMATCH'));
  if (r.tamper_flags.length > 0) return none(glance('TAMPER_FLAGGED'));
  return none({ status: 'VALIDATED', reasons: [], expiresOn: r.expiry_date });
}

function judgePassport(
  r: DocVlmResult,
  constraints: JudgeConstraints,
  applicant: ApplicantFacts,
  asOf: Date,
): Judgement {
  const none = (verdict: Verdict): Judgement => ({ verdict, passport: null });
  const lines = r.mrz_lines === null ? undefined : normalizeMrzLines(r.mrz_lines);
  const shape = lines === undefined ? 'UNREADABLE' : classifyMrz(lines);
  // a domestic ID is refused whatever else the model says: its zone shape or its class
  if (shape === 'ID_CARD' || r.doc_class === 'NATIONAL_ID')
    return none(reject('UNSUPPORTED_DOCUMENT_TYPE_DOMESTIC_ID'));
  if (lines === undefined || shape !== 'TD3') return none(glance('MRZ_UNREADABLE'));
  const zone = parseTd3(lines);
  if (zone === undefined) return none(glance('MRZ_UNREADABLE'));
  if (!allChecksPass(zone)) return none(glance('MRZ_CHECK_DIGIT_FAILED'));
  if (applicant.dob === null || applicant.fullNameLatin === null)
    return none(glance('APPLICANT_PROFILE_INCOMPLETE'));
  if (!dobMatches(applicant.dob, zone.dobYymmdd)) return none(reject('MRZ_DOB_MISMATCH'));
  const expiry = expiryOf(zone.expiryYymmdd);
  if (expiry === undefined) return none(glance('MRZ_UNREADABLE'));
  if (!validForMonths(expiry, asOf, constraints.min_validity_months ?? 0))
    return none(reject('PASSPORT_VALIDITY_TOO_SHORT'));
  if (r.doc_class !== 'PASSPORT_BIO')
    return none(
      r.confidence >= MIN_CLASS_CONFIDENCE ? reject('WRONG_DOCUMENT_TYPE') : glance('LOW_CONFIDENCE'),
    );
  if (r.confidence < MIN_CLASS_CONFIDENCE) return none(glance('LOW_CONFIDENCE'));
  if (r.tamper_flags.length > 0) return none(glance('TAMPER_FLAGGED'));
  if (!nameMatchesZone(applicant.fullNameLatin, zone)) return none(glance('NAME_MISMATCH'));
  return {
    verdict: { status: 'VALIDATED', reasons: [], expiresOn: expiry.toISOString().slice(0, 10) },
    passport: { issuer: zone.issuer, documentNumber: zone.documentNumber },
  };
}
