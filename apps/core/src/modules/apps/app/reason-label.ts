import type { Locale } from '@prometheus/copy';

/**
 * Applicant-facing labels of ineligibility reason codes per locale (TECH_CONSULT-12 Q2). COPY-U1 binds none, and a label is
 * copy this studio may not invent (verbatim-copy rule), so every table is empty and the raw code is the interim output.
 * UPSTREAM marketing/legal: bind `reason.*` labels in `az`/`ru`/`en`; they are filled in here and nowhere else.
 */
const LABELS: Readonly<Record<Locale, Readonly<Record<string, string>>>> = { az: {}, ru: {}, en: {} };

/** The single place a reason code becomes text for the applicant. */
export function reasonLabel(code: string, locale: Locale): string {
  return LABELS[locale][code] ?? code;
}
