import { copyText, type CopyKey, type Locale } from '@prometheus/copy';

/**
 * Applicant-facing labels of reason codes per locale. A label is copy this studio may not invent (verbatim-copy rule), so a code
 * with no COPY-U1 binding renders as the RAW CODE (interim output; UPSTREAM marketing: bind the remaining `reason.*` and document
 * reasons). A code that COPY-U1 binds goes through `copyText`, i.e. the imported, hash-pinned string, never a literal here.
 */
const COPY_KEY_OF_REASON: Readonly<Record<string, CopyKey>> = {
  // T6 M-A exit criterion: the interim document-class refusal reads `doc.issue.wrong_document_class` (COPY-U1 v1.5)
  CLASS_MISMATCH: 'doc.issue.wrong_document_class',
  // TC-25 R-3 Tier A: the reason is TRUTHFULLY described by an existing COPY-U1 key
  SIGNED_PDF_ACTIVE_CONTENT: 'doc.issue.active_content_rejected',
  INPUT_TOO_LARGE: 'doc.issue.file_too_large',
  TOO_MANY_PAGES: 'doc.issue.file_too_large',
  MAGIC_BYTES_MISMATCH: 'doc.issue.invalid_format_or_corrupt',
  PDF_UNPARSABLE: 'doc.issue.invalid_format_or_corrupt',
  UNSUPPORTED_DOCUMENT_TYPE_DOMESTIC_ID: 'doc.issue.internal_id_rejected',
  PASSPORT_VALIDITY_TOO_SHORT: 'doc.issue.document_expired_or_too_soon',
  MRZ_DOB_MISMATCH: 'doc.issue.name_or_dob_mismatch',
  NAME_MISMATCH: 'doc.issue.name_or_dob_mismatch',
  MRZ_UNREADABLE: 'doc.issue.unreadable_or_low_resolution',
  PREVIEW_WITHHELD_SENSITIVE: 'doc.issue.preview_withheld_sensitive',
  WRONG_DOCUMENT_TYPE: 'doc.issue.wrong_document_class',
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

export const isCopyBoundReason = (code: string): boolean => Object.hasOwn(COPY_KEY_OF_REASON, code);

/** The single place a reason code becomes text for the applicant. */
export function reasonLabel(code: string, locale: Locale): string {
  const key = Object.hasOwn(COPY_KEY_OF_REASON, code) ? COPY_KEY_OF_REASON[code] : undefined;
  return key === undefined ? code : copyText(locale, key);
}
