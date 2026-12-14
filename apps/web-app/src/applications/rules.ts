import type { CopyKey } from '@prometheus/copy/strings';

/**
 * The two server decisions the workspace mirrors (no imports beyond a type: tests/e2e-web/fitness/vault-client-parity.test.ts loads this
 * file next to apps/core and proves the twins agree).
 */

/**
 * Health data under GDPR Art. 9, as the server's requirement registry classifies it (apps/core `requirements/registry.ts` HEALTH_ART9 rows,
 * and an unknown code carrying a health token). CONTRACT_GAP: the checklist answer does not say how a line is handled, so the client keeps
 * this mirror (a fitness test pins it to the registry); it errs toward asking for consent.
 */
const HEALTH_CODES: ReadonlySet<string> = new Set([
  'OCCUPATIONAL_MEDICAL_EXAM',
  'MEDICAL_CERTIFICATE',
  'VACCINATION_RECORD',
  'DISABILITY_CERT',
]);
export const HEALTH_TOKENS: readonly string[] = [
  'MEDICAL',
  'HEALTH',
  'VACCINATION',
  'VACCINE',
  'HIV',
  'TB',
  'TUBERCULOSIS',
  'DISABILITY',
];

export function isHealthLike(code: string): boolean {
  return HEALTH_CODES.has(code) || code.split('_').some((token) => HEALTH_TOKENS.includes(token));
}

export const healthCodes = (): readonly string[] => [...HEALTH_CODES];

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
