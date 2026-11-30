import { isEu27 } from '@prometheus/kernel';
import type { ConsentEntry, ConsentKind, Locale, ProfileCompletionRequest } from '@prometheus/contracts';
import { isMinor } from './age.js';

/**
 * Pure decision of `PUT /api/v1/profile/completion` (ENG-T3 §3.3), in the spec's order:
 *  1. EU-27 citizenship or residence -> EU_RESIDENCY_NOT_SUPPORTED (nothing is persisted);
 *  2. `<18` without a minor-notice acknowledgement carrying the exact COPY-U1 hash -> MINOR_NOTICE_ACK_REQUIRED;
 *  3. consents: TERMS_PRIVACY + NON_EU_CONFIRM with their exact COPY-U1 hashes, plus one MARKETING_* entry per
 *     channel opted into (and none for channels not opted into).
 * `expectedSha` resolves `copySha256(locale, key)`; the decision never sees or composes copy text.
 */

export type ConsentCopyKey =
  | 'auth.signup.terms'
  | 'auth.signup.non_eu_confirm'
  | 'auth.signup.minor_notice'
  | 'auth.consent.marketing_telegram'
  | 'auth.consent.marketing_whatsapp'
  | 'auth.consent.marketing_email';

export const CONSENT_COPY_KEY: Readonly<Partial<Record<ConsentKind, ConsentCopyKey>>> = {
  TERMS_PRIVACY: 'auth.signup.terms',
  NON_EU_CONFIRM: 'auth.signup.non_eu_confirm',
  MINOR_NOTICE: 'auth.signup.minor_notice',
  MARKETING_TELEGRAM: 'auth.consent.marketing_telegram',
  MARKETING_WHATSAPP: 'auth.consent.marketing_whatsapp',
  MARKETING_EMAIL: 'auth.consent.marketing_email',
};

const MARKETING: ReadonlyArray<readonly [ConsentKind, 'telegram' | 'whatsapp' | 'email']> = [
  ['MARKETING_TELEGRAM', 'telegram'],
  ['MARKETING_WHATSAPP', 'whatsapp'],
  ['MARKETING_EMAIL', 'email'],
];

export interface ConsentToRecord {
  readonly kind: ConsentKind;
  readonly granted: boolean;
  readonly copyKey: ConsentCopyKey;
  readonly copySha256: string;
  readonly locale: Locale;
}

export type CompletionDecision =
  | { readonly ok: true; readonly minor: boolean; readonly consents: readonly ConsentToRecord[] }
  | { readonly ok: false; readonly reason: 'EU_RESIDENCY' }
  | { readonly ok: false; readonly reason: 'MINOR_ACK_REQUIRED' }
  | { readonly ok: false; readonly reason: 'CONSENT_INVALID'; readonly detail: string };

export function decideProfileCompletion(
  request: ProfileCompletionRequest,
  nowUtc: Date,
  expectedSha: (locale: Locale, key: ConsentCopyKey) => string,
): CompletionDecision {
  if (isEu27(request.citizenship_country) || isEu27(request.residence_country)) {
    return { ok: false, reason: 'EU_RESIDENCY' };
  }
  const locale = request.preferred_language;
  const minor = isMinor(request.dob, nowUtc);
  if (minor) {
    const want = expectedSha(locale, 'auth.signup.minor_notice');
    if (request.minor_notice_ack?.copy_sha256 !== want) return { ok: false, reason: 'MINOR_ACK_REQUIRED' };
  }

  const byKind = new Map<ConsentKind, ConsentEntry>();
  for (const entry of request.consents) {
    if (byKind.has(entry.kind))
      return { ok: false, reason: 'CONSENT_INVALID', detail: `duplicate ${entry.kind}` };
    byKind.set(entry.kind, entry);
  }
  const optIn = request.marketing_opt_in ?? { telegram: false, whatsapp: false, email: false };
  const required: ConsentKind[] = ['TERMS_PRIVACY', 'NON_EU_CONFIRM'];
  for (const [kind, channel] of MARKETING) if (optIn[channel]) required.push(kind);
  for (const kind of byKind.keys()) {
    if (!required.includes(kind)) {
      return { ok: false, reason: 'CONSENT_INVALID', detail: `${kind} is not expected in this request` };
    }
  }

  const consents: ConsentToRecord[] = [];
  for (const kind of required) {
    const copyKey = CONSENT_COPY_KEY[kind];
    const entry = byKind.get(kind);
    if (copyKey === undefined) throw new RangeError(`no copy key for ${kind}`);
    const sha = expectedSha(locale, copyKey);
    if (entry === undefined || entry.copy_key !== copyKey || entry.copy_sha256 !== sha) {
      return {
        ok: false,
        reason: 'CONSENT_INVALID',
        detail: `${kind} must acknowledge ${copyKey} (${locale})`,
      };
    }
    consents.push({ kind, granted: true, copyKey, copySha256: sha, locale });
  }
  if (minor) {
    consents.push({
      kind: 'MINOR_NOTICE',
      granted: true,
      copyKey: 'auth.signup.minor_notice',
      copySha256: expectedSha(locale, 'auth.signup.minor_notice'),
      locale,
    });
  }
  return { ok: true, minor, consents };
}
