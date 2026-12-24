import type { CopyKey } from './strings.js';

/**
 * Which COPY-U1 text says why a document did not pass, per reason code of the vault (`@prometheus/copy/document-reasons`, browser-safe). One table for everybody who tells the student: the core's
 * notices and the web app's document row (`document-reason-parity.test.ts` holds the app's copy to it).
 *
 * `parked` is the notice text (`doc.issue.*`). `refused` is the approved refusal (`doc.refusal.*`, COPY-U1 v1.7), which states a finding, so it is never said of a file that waits for a human. A code
 * without a truthful COPY-U1 text has no line: whoever shows it decides what an unnamed reason looks like, and never borrows a key.
 */
interface DocumentReasonCopy {
  readonly parked: CopyKey | null;
  readonly refused: CopyKey | null;
}
const both = (key: CopyKey): DocumentReasonCopy => ({ parked: key, refused: key });
const each = (parked: CopyKey, refused: CopyKey): DocumentReasonCopy => ({ parked, refused });

export const DOCUMENT_REASON_COPY: Readonly<Record<string, DocumentReasonCopy>> = {
  CLASS_MISMATCH: each('doc.issue.wrong_document_class', 'doc.refusal.wrong_document_type'),
  WRONG_DOCUMENT_TYPE: each('doc.issue.wrong_document_class', 'doc.refusal.wrong_document_type'),
  SIGNED_PDF_ACTIVE_CONTENT: both('doc.issue.active_content_rejected'),
  INPUT_TOO_LARGE: both('doc.issue.file_too_large'),
  TOO_MANY_PAGES: both('doc.issue.file_too_large'),
  MAGIC_BYTES_MISMATCH: both('doc.issue.invalid_format_or_corrupt'),
  PDF_UNPARSABLE: both('doc.issue.invalid_format_or_corrupt'),
  UNSUPPORTED_DOCUMENT_TYPE_DOMESTIC_ID: both('doc.issue.internal_id_rejected'),
  PASSPORT_VALIDITY_TOO_SHORT: each('doc.issue.document_expired_or_too_soon', 'doc.refusal.expired_document'),
  MRZ_DOB_MISMATCH: each('doc.issue.name_or_dob_mismatch', 'doc.refusal.name_or_identity_mismatch'),
  NAME_MISMATCH: each('doc.issue.name_or_dob_mismatch', 'doc.refusal.name_or_identity_mismatch'),
  MRZ_UNREADABLE: each('doc.issue.unreadable_or_low_resolution', 'doc.refusal.illegible_or_cropped'),
  // the text says the file is queued and needs no new upload: false once it is refused
  PREVIEW_WITHHELD_SENSITIVE: { parked: 'doc.issue.preview_withheld_sensitive', refused: null },
  // parked, the student is not told of a suspicion: no approved text says it
  TAMPER_FLAGGED: { parked: null, refused: 'doc.refusal.untrusted_or_altered_file' },
};

/** `null`: COPY-U1 has no truthful text for this reason and this outcome. */
export const documentReasonCopyKey = (reason: string, outcome: 'parked' | 'refused'): CopyKey | null =>
  Object.hasOwn(DOCUMENT_REASON_COPY, reason) ? (DOCUMENT_REASON_COPY[reason]?.[outcome] ?? null) : null;
