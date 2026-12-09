/**
 * The PoliMi translation waiver (HUMAN-4, architect M-A3b C1 ruling 2). A prior-degree translation is waived ONLY when two independent
 * facts agree on a language the programme lists as accepted without translation: what the applicant stated about the prior degree (the
 * profile snapshot frozen at payment) AND what a VALIDATED diploma of the applicant says it was taught in (the vision model's reading, stored
 * as `report_json.instruction_language`). The model's reading is untrusted: alone it never waives anything. Pure.
 */

/**
 * The Wiki requirement codes that are the official translation of the prior degree. This list and `PRIOR_DEGREE_DIPLOMA_CODES` are
 * duplicated here, not read from the vault requirement registry, because the apps module owns the checklist and the vault already imports the
 * apps module (a registry read from here would close a module cycle). A fitness test anchors both lists to the registry keys; extracting the
 * registry to a leaf module (architect carry C-2) removes the duplication.
 */
export const TRANSLATION_OF_PRIOR_DEGREE_CODES: readonly string[] = [
  'OFFICIAL_TRANSLATION_DEGREE_TRANSCRIPT',
];

/**
 * The only requirement slot whose DIPLOMA-class document is evidence of the prior degree's language (architect M-A4 C1 H-1). A school
 * certificate, a transcript or a translation may also read as class DIPLOMA, but they say nothing about the language of the prior degree.
 */
export const PRIOR_DEGREE_DIPLOMA_CODES: readonly string[] = ['BACHELOR_DIPLOMA_OR_ENROLLMENT'];

/** Why the system waived the item (`apps.checklist_item.waiver_reason`; `waived_by_admin_id` stays NULL: no human did). */
export const TRANSLATION_WAIVER_REASON = 'INSTRUCTION_LANGUAGE_ACCEPTED';

export interface TranslationWaiverFacts {
  /** The blueprint's `translation_waiver_languages` (the programme lists none: no waiver, e.g. WUT). */
  readonly listedLanguages: readonly string[];
  /** The applicant's own statement: the language the prior degree was taught in (profile snapshot). */
  readonly profileLanguage: string | null;
  /** `report_json.instruction_language` of every VALIDATED diploma-class document of the applicant in a `PRIOR_DEGREE_DIPLOMA_CODES` slot (null: the page stated none). */
  readonly diplomaLanguages: readonly (string | null)[];
}

/** Conjunctive and fail-closed: listed, stated, read by the model on at least one diploma, and contradicted by none. */
export function translationWaiverApplies(f: TranslationWaiverFacts): boolean {
  const language = f.profileLanguage;
  if (language === null || !f.listedLanguages.includes(language)) return false;
  return (
    f.diplomaLanguages.some((l) => l === language) &&
    f.diplomaLanguages.every((l) => l === null || l === language)
  );
}

/** The stored blueprint's list, re-read defensively (a stored JSON is not a type): anything but a short array of two-letter codes is no list. */
export function listedWaiverLanguagesOf(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length > 10) return [];
  const codes = raw.filter((x): x is string => typeof x === 'string' && /^[a-z]{2}$/.test(x));
  return codes.length === raw.length ? codes : [];
}

/** A stored two-letter code or nothing. */
export function languageCodeOf(raw: unknown): string | null {
  return typeof raw === 'string' && /^[a-z]{2}$/.test(raw) ? raw : null;
}
