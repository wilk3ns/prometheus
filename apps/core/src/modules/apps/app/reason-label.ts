import { copyText, type CopyKey, type Locale } from '@prometheus/copy';
import { documentReasonCopyKey } from '@prometheus/copy/document-reasons';

/**
 * Applicant-facing labels of reason codes per locale. A label is copy this studio may not invent (verbatim-copy rule), so a code
 * with no COPY-U1 binding renders as the RAW CODE (interim output; UPSTREAM marketing: bind the remaining `reason.*` and document
 * reasons). A code that COPY-U1 binds goes through `copyText`, i.e. the imported, hash-pinned string, never a literal here.
 */
const APPLICATION_REASON_COPY: Readonly<Record<string, CopyKey>> = {
  // HUMAN-2 / FO-T6-4: a material change after payment is a Scenario A reason, bound by COPY-U1 section 4
  INSTRUCTION_LANGUAGE_CHANGED: 'scenario_a.reason.instruction_language_changed',
  MATERIAL_TUITION_INCREASE: 'scenario_a.reason.material_tuition_increase',
};

/**
 * TC-25 R-3 Tier B: document reasons with no truthful COPY-U1 key yet. They render as the RAW code (acceptable only because no real user exists
 * before T8). A non-empty set is a T8 RELEASE_AUDIT blocker; marketing owns the missing keys (UPSTREAM).
 */
export const UNBOUND_PENDING_COPY: ReadonlySet<string> = new Set([
  'INFECTED',
  'PIXEL_LIMIT',
  'FORMAT_NOT_ACCEPTED',
  'MRZ_CHECK_DIGIT_FAILED',
  'PREVIEW_WITHHELD_FRAMING',
  'CONSTRAINT_VIOLATION',
  'LOW_CONFIDENCE',
  'TAMPER_FLAGGED',
  'INPUT_SHA256_MISMATCH',
  'SANDBOX_OUTPUT_COLLISION',
  'PROCESSING_LIMIT',
  'PROCESSING_FAILED',
  'VLM_UNAVAILABLE',
  'VLM_OUTPUT_INVALID',
  'VLM_SLOT_CAP_REACHED',
  'VLM_APPLICANT_CAP_REACHED',
  'APPLICANT_PROFILE_INCOMPLETE',
  // T8 P8a: a withdrawn Art. 9 upload; no approved text labels it (architect UPSTREAM flag 2), so it shows as the raw code until marketing supplies one
  'CONSENT_WITHDRAWN',
]);

/** A notice names a document reason by its `parked` text, whatever became of the document (whether a refusal should read `doc.refusal.*` here too is a question to marketing). */
const copyKeyOf = (code: string): CopyKey | null =>
  Object.hasOwn(APPLICATION_REASON_COPY, code)
    ? (APPLICATION_REASON_COPY[code] ?? null)
    : documentReasonCopyKey(code, 'parked');

export const isCopyBoundReason = (code: string): boolean => copyKeyOf(code) !== null;

/** The single place a reason code becomes text for the applicant. */
export function reasonLabel(code: string, locale: Locale): string {
  const key = copyKeyOf(code);
  return key === null ? code : copyText(locale, key);
}
