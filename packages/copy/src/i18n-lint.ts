import { sha256Hex } from '@prometheus/kernel';
import { COPY_U1 } from './generated/copy-u1.generated.js';

/**
 * i18n-lint (ENG-T3 Gate 1): 100% az/ru/en parity across all COPY-U1 keys.
 *  - every key has a non-empty string in each locale;
 *  - every locale string still hashes to its import-time SHA-256 (no hand edits);
 *  - all locales of a key use exactly the same `{placeholder}` set;
 *  - the keys this tranche depends on exist.
 */

export interface I18nLintIssue {
  readonly key: string;
  readonly problem: string;
}

const LOCALES = ['az', 'ru', 'en'] as const;

/** Keys the T3 backend binds (consents, disclosures, OTP mail, chat opening line). */
export const T3_REQUIRED_KEYS = [
  'auth.signup.terms',
  'auth.signup.non_eu_confirm',
  'auth.signup.minor_notice',
  'auth.consent.marketing_telegram',
  'auth.consent.marketing_whatsapp',
  'auth.consent.marketing_email',
  'intake.voice.ai_banner',
  'intake.voice.qa_audio_banner',
  'intake.chat.ai_banner',
  'intake.chat.opening_line',
  'email.signin_otp.subject',
  'email.signin_otp.body',
] as const;

function names(text: string): string {
  return [...new Set([...text.matchAll(/\{([a-z_]+)\}/g)].map((m) => m[1] ?? ''))].sort().join(',');
}

export function i18nLint(
  catalog: {
    readonly entries: Readonly<
      Record<
        string,
        {
          readonly text: Readonly<Record<string, string>>;
          readonly sha256: Readonly<Record<string, string>>;
        }
      >
    >;
  } = COPY_U1,
): I18nLintIssue[] {
  const issues: I18nLintIssue[] = [];
  for (const [key, e] of Object.entries(catalog.entries)) {
    for (const locale of LOCALES) {
      const text = e.text[locale];
      if (text === undefined || text.trim() === '') {
        issues.push({ key, problem: `missing ${locale}` });
        continue;
      }
      if (sha256Hex(text) !== e.sha256[locale]) issues.push({ key, problem: `${locale} hash drift` });
    }
    const sets = new Set(LOCALES.map((l) => names(e.text[l] ?? '')));
    if (sets.size !== 1) issues.push({ key, problem: `placeholder mismatch: ${[...sets].join(' | ')}` });
  }
  for (const key of T3_REQUIRED_KEYS) {
    if (!Object.hasOwn(catalog.entries, key)) issues.push({ key, problem: 'required by T3 but missing' });
  }
  return issues;
}
