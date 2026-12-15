import { sha256Hex } from '@prometheus/kernel';
import {
  COPY_SOURCE,
  CopyRenderError,
  ENTRIES,
  LOCALES,
  fillPlaceholders,
  isCopyKey,
  isLocale,
  placeholders,
  type CopyKey,
  type Locale,
  type RenderOptions,
} from './strings.js';

/**
 * Trilingual product copy (COPY-U1), imported VERBATIM from the vault by `scripts/import-copy-u1.mjs`.
 * Legal, consent and disclosure strings are never paraphrased, translated or composed here: callers address
 * them by key, and every consent record stores `copySha256(locale, key)` — the SHA-256 of the exact string
 * the applicant was shown, recomputed at runtime and asserted against the import-time hash.
 */

export { LOCALES, isLocale, placeholders, CopyRenderError, COPY_SOURCE, isCopyKey };
export type { Locale, CopyKey, RenderOptions };

export class CopyIntegrityError extends Error {
  override readonly name = 'CopyIntegrityError';
}

/**
 * Boot assertion (MA1-C2 ruling 3): every string of every locale still hashes to its import-time SHA-256. `copyText` checks one string
 * lazily; this checks all of them once, so a drifted generated file fails the process at boot instead of mid-request. Returns the number
 * of strings verified. `entries` is injectable only so a test can prove the failing control.
 */
export function assertCopyIntegrity(entries: typeof ENTRIES = ENTRIES): number {
  let checked = 0;
  for (const [key, e] of Object.entries(entries)) {
    for (const locale of LOCALES) {
      if (sha256Hex(e.text[locale]) !== e.sha256[locale])
        throw new CopyIntegrityError(`${key}.${locale} does not match its import-time SHA-256`);
      checked += 1;
    }
  }
  return checked;
}

function entry(key: CopyKey) {
  const e = ENTRIES[key];
  if (e === undefined) throw new CopyIntegrityError(`unknown copy key ${key}`);
  return e;
}

/** The exact verbatim string (placeholders unrendered). */
export function copyText(locale: Locale, key: CopyKey): string {
  const e = entry(key);
  const text = e.text[locale];
  // drift guard: the runtime string must still be the string whose hash was recorded at import
  if (sha256Hex(text) !== e.sha256[locale]) {
    throw new CopyIntegrityError(`${key}.${locale} does not match its import-time SHA-256`);
  }
  return text;
}

/** SHA-256 (lower-case hex, UTF-8) of the exact verbatim string `key` in `locale`. */
export function copySha256(locale: Locale, key: CopyKey): string {
  copyText(locale, key);
  return entry(key).sha256[locale];
}

/**
 * Fills `{var}` placeholders of the hash-verified verbatim string. The variable set must match the string's placeholders exactly
 * (missing or extra variables are errors), so a template change can never silently drop a value.
 */
export function renderCopy(
  locale: Locale,
  key: CopyKey,
  vars: Readonly<Record<string, string | number>>,
  options: RenderOptions,
): string {
  return fillPlaceholders(copyText(locale, key), key, vars, options);
}

export { i18nLint, type I18nLintIssue } from './i18n-lint.js';
