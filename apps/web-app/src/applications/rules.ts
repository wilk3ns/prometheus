import type { CopyKey } from '@prometheus/copy/strings';

/**
 * The server decision the workspace mirrors (no imports beyond a type: tests/e2e-web/fitness/vault-client-parity.test.ts loads this
 * file next to apps/core and proves the twins agree). The Art. 9 classification is NOT mirrored any more: each checklist line carries
 * the server's own `handling` (ENG-T7 M-Q B).
 */

/**
 * The COPY-U1 `doc.issue.*` text of a vault reason code: exactly the document pairs of apps/core `reason-label.ts` (what the e-mail /
 * Telegram notice says; a fitness test pins the parity). A code core leaves unbound for want of a truthful COPY-U1 key (TC-25 R-3 Tier B:
 * INFECTED, PIXEL_LIMIT, FORMAT_NOT_ACCEPTED, ...) has no line here: the row shows the studio's generic refusal, never a borrowed key.
 */
const ISSUE: Readonly<Record<string, CopyKey>> = {
  CLASS_MISMATCH: 'doc.issue.wrong_document_class',
  WRONG_DOCUMENT_TYPE: 'doc.issue.wrong_document_class',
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
};

export const issueKeyOf = (reason: string): CopyKey | null => ISSUE[reason] ?? null;

/**
 * The COPY-U1 v1.7 `doc.refusal.*` text of a REFUSED document (never of one parked for a human: these texts state a finding). `null`: the
 * server's code is outside the six approved refusals. `missing_translation_or_apostille` has no code of its own yet.
 */
const REFUSAL: Readonly<Record<string, CopyKey>> = {
  CLASS_MISMATCH: 'doc.refusal.wrong_document_type',
  WRONG_DOCUMENT_TYPE: 'doc.refusal.wrong_document_type',
  PASSPORT_VALIDITY_TOO_SHORT: 'doc.refusal.expired_document',
  MRZ_DOB_MISMATCH: 'doc.refusal.name_or_identity_mismatch',
  NAME_MISMATCH: 'doc.refusal.name_or_identity_mismatch',
  MRZ_UNREADABLE: 'doc.refusal.illegible_or_cropped',
  TAMPER_FLAGGED: 'doc.refusal.untrusted_or_altered_file',
};

/**
 * What a refused document's row says for a reason: the approved refusal, else the notice text of the same reason. Not
 * `preview_withheld_sensitive`: that text says the file is queued and needs no new upload, which is false once it is refused.
 */
export const refusalKeyOf = (reason: string): CopyKey | null =>
  REFUSAL[reason] ?? (reason === 'PREVIEW_WITHHELD_SENSITIVE' ? null : issueKeyOf(reason));
