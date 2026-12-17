import type { DocClass, DocumentReasonCode } from '@prometheus/contracts';
import type { JudgeConstraints, Verdict } from './document-judge.js';
import { validForMonths } from './mrz.js';
import type { Handling } from './requirement-handling.js';

/**
 * Which earlier verdict on the same verified bytes may be reused at $0 (TECH_CONSULT-16 HIGH-1). Only a verdict that is a statement
 * about the CONTENT of the document is reusable: a transient failure (model unavailable, a cap, a collision) or a verdict that depends
 * on the applicant's profile at that time (dob / name / validity) must be decided again. The table is exhaustive over every
 * `DocumentReasonCode`: a new code does not compile until somebody decides.
 */
const REUSE = {
  // content statements: the same bytes will say the same thing
  WRONG_DOCUMENT_TYPE: true,
  UNSUPPORTED_DOCUMENT_TYPE_DOMESTIC_ID: true,
  MRZ_UNREADABLE: true,
  MRZ_CHECK_DIGIT_FAILED: true,
  LOW_CONFIDENCE: true,
  TAMPER_FLAGGED: true,
  // everything else is transient, or depends on the applicant / the slot / the sandbox run. CLASS_MISMATCH depends on the slot's
  // `expected` classes (a registry row, versioned): a registry change must be able to clear it, so it is decided again
  CLASS_MISMATCH: false,
  MAGIC_BYTES_MISMATCH: false,
  INFECTED: false,
  SIGNED_PDF_ACTIVE_CONTENT: false,
  INPUT_SHA256_MISMATCH: false,
  INPUT_TOO_LARGE: false,
  TOO_MANY_PAGES: false,
  PIXEL_LIMIT: false,
  PDF_UNPARSABLE: false,
  SANDBOX_OUTPUT_COLLISION: false,
  PROCESSING_LIMIT: false,
  PROCESSING_FAILED: false,
  MRZ_DOB_MISMATCH: false,
  PASSPORT_VALIDITY_TOO_SHORT: false,
  CONSTRAINT_VIOLATION: false,
  FORMAT_NOT_ACCEPTED: false,
  PREVIEW_WITHHELD_FRAMING: false,
  PREVIEW_WITHHELD_SENSITIVE: false,
  NAME_MISMATCH: false,
  VLM_UNAVAILABLE: false,
  VLM_OUTPUT_INVALID: false,
  VLM_SLOT_CAP_REACHED: false,
  VLM_APPLICANT_CAP_REACHED: false,
  APPLICANT_PROFILE_INCOMPLETE: false,
  CONSENT_WITHDRAWN: false,
} as const satisfies Record<DocumentReasonCode, boolean>;

export const isReusableReason = (code: DocumentReasonCode): boolean => REUSE[code];

export interface PriorVerdict {
  readonly status: 'VALIDATED' | 'REJECTED' | 'NEEDS_HUMAN_GLANCE';
  readonly reasons: readonly DocumentReasonCode[];
  readonly expiresOn: string | null;
}

/** A prior verdict plus what the reusing document inherits of the prior reading besides the verdict. */
export interface PriorDocument extends PriorVerdict {
  /** The prior document's parked language of instruction (a two-letter code), so a re-uploaded identical diploma can still waive a translation. */
  readonly instructionLanguage: string | null;
  /** The prior document's recorded class: the waiver reads `doc_class = DIPLOMA`, so a reused diploma must keep it. Null when none or unrecognised. */
  readonly docClass: DocClass | null;
}

/**
 * The verdict to reuse, or `undefined` when the document must be judged (and metered) again. Pure.
 *
 * A VALIDATED reuse is deliberately NOT tied to REQUIREMENT_REGISTRY_VERSION (reviewer cycle 2, decided: document, do not re-judge):
 * the verdict records no registry version, and recording one needs a column and a backfill for a path that cannot occur unreviewed.
 * A registry row change is a governance PR that must bump the version, and any slot whose handling it tightens is re-judged by that
 * release procedure, not silently by this function. (CLASS_MISMATCH is the one rejection that depends on a row; it is never reused.)
 */
export function reusableVerdict(
  prior: PriorVerdict,
  handling: Handling,
  constraints: JudgeConstraints,
  asOf: Date,
): Verdict | undefined {
  if (prior.status === 'VALIDATED') {
    if (handling.kind === 'PASSPORT') {
      // a passport validated long ago may be too close to expiry now (or for a stricter slot)
      if (prior.expiresOn === null) return undefined;
      const expiry = new Date(`${prior.expiresOn}T00:00:00Z`);
      if (!validForMonths(expiry, asOf, constraints.min_validity_months ?? 0)) return undefined;
    }
    return { status: 'VALIDATED', reasons: [], expiresOn: prior.expiresOn };
  }
  if (prior.reasons.length === 0 || !prior.reasons.every(isReusableReason)) return undefined;
  return { status: prior.status, reasons: prior.reasons };
}
