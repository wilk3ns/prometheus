import { copyText, type CopyKey, type Locale } from '@prometheus/copy';

/**
 * Applicant-facing labels of reason codes per locale. A label is copy this studio may not invent (verbatim-copy rule), so a code
 * with no COPY-U1 binding renders as the RAW CODE (interim output; UPSTREAM marketing: bind the remaining `reason.*` and document
 * reasons). A code that COPY-U1 binds goes through `copyText`, i.e. the imported, hash-pinned string, never a literal here.
 */
const COPY_KEY_OF_REASON: Readonly<Record<string, CopyKey>> = {
  // T6 M-A exit criterion: the interim document-class refusal reads `doc.issue.wrong_document_class` (COPY-U1 v1.5)
  CLASS_MISMATCH: 'doc.issue.wrong_document_class',
};

/** The single place a reason code becomes text for the applicant. */
export function reasonLabel(code: string, locale: Locale): string {
  const key = Object.hasOwn(COPY_KEY_OF_REASON, code) ? COPY_KEY_OF_REASON[code] : undefined;
  return key === undefined ? code : copyText(locale, key);
}
