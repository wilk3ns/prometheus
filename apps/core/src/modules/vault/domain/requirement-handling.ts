import type { DocClass } from '@prometheus/contracts';

/**
 * How the vault HANDLES a document, decided from the Wiki requirement code of its slot (TC-15). The Wiki vocabulary is product data and
 * stays as the curators wrote it (`PASSPORT`, `TRANSCRIPT_OF_RECORDS`, ...); the sandbox and the judge speak a closed set of handling
 * kinds. A code that looks identity-like but is not a known passport is WITHHELD (no preview, no model, a human glance), never judged as
 * a passport: the TD3 mask geometry would leak faces on other layouts and the fraud HMAC would be computed on a non-passport.
 *
 * Pure: no I/O, no clock. Resolution order is first-match; exact tables before tokens; tokens are whole `_`-separated words.
 */
export type Handling =
  /** An ICAO bio page: sandbox type `PASSPORT_BIO` (masked preview, page cap 4, framing), MRZ judge, fraud HMAC. */
  | { readonly kind: 'PASSPORT' }
  /** Text the applicant wrote: extracted by the sandbox, no preview, no vision model. */
  | { readonly kind: 'TEXT' }
  /** A portrait photo: no preview, no model, deterministic checks only. */
  | { readonly kind: 'PORTRAIT_PHOTO' }
  /** Identity-, health- or biometric-like: no preview, no model, parked for a human. */
  | { readonly kind: 'SENSITIVE_WITHHELD' }
  /** Everything else: masked-free preview read by the blind vision model; `allowed` is the interim class map (reviewer M-1). */
  | { readonly kind: 'GENERAL'; readonly allowed: readonly DocClass[] | undefined };

const PASSPORT_CODES: ReadonlySet<string> = new Set(['PASSPORT', 'PASSPORT_BIO']);
const TEXT_CODES: ReadonlySet<string> = new Set(['CV_RESUME', 'MOTIVATION_LETTER', 'SOP']);
const PHOTO_CODES: ReadonlySet<string> = new Set(['PASSPORT_PHOTO', 'PHOTO']);
const SENSITIVE_TOKENS: ReadonlySet<string> = new Set([
  'PASSPORT',
  'PASSPORTS',
  'ID',
  'IDCARD',
  'NATIONAL',
  'IDENTITY',
  'VISA',
  'RESIDENCE',
  'PERMIT',
  'PHOTO',
  'PHOTOS',
  'PORTRAIT',
  'SELFIE',
  'BIOMETRIC',
  'BIOMETRICS',
  'FACE',
  'DRIVER',
  'DRIVING',
  'MEDICAL',
  'HEALTH',
  'VACCINATION',
  'VACCINE',
  'HIV',
  'TB',
  'TUBERCULOSIS',
  'DISABILITY',
]);

/** INTERIM map (product ruling pending): a slot whose code is not listed is not gated; a mismatch is a human glance, never a rejection. */
function allowedClasses(code: string): readonly DocClass[] | undefined {
  if (code.startsWith('TRANSCRIPT')) return ['TRANSCRIPT', 'CERTIFICATE', 'DIPLOMA'];
  if (code.startsWith('DIPLOMA')) return ['DIPLOMA', 'CERTIFICATE', 'TRANSCRIPT'];
  if (code.endsWith('_CERT') || code.endsWith('_CERTIFICATE'))
    return ['CERTIFICATE', 'DIPLOMA', 'TRANSCRIPT'];
  if (code.endsWith('_LETTER') || code.startsWith('RECOMMENDATION')) return ['LETTER', 'CERTIFICATE'];
  return undefined;
}

export function handlingOf(requirementCode: string): Handling {
  if (PASSPORT_CODES.has(requirementCode)) return { kind: 'PASSPORT' };
  if (TEXT_CODES.has(requirementCode)) return { kind: 'TEXT' };
  if (PHOTO_CODES.has(requirementCode)) return { kind: 'PORTRAIT_PHOTO' };
  if (requirementCode.split('_').some((t) => SENSITIVE_TOKENS.has(t))) return { kind: 'SENSITIVE_WITHHELD' };
  return { kind: 'GENERAL', allowed: allowedClasses(requirementCode) };
}

/** What the sandbox is told. Invariant: `'PASSPORT_BIO'` if and only if `handlingOf(code).kind === 'PASSPORT'`. */
export function sandboxDeclaredType(requirementCode: string): string {
  return handlingOf(requirementCode).kind === 'PASSPORT' ? 'PASSPORT_BIO' : requirementCode;
}

/** Does the sandbox build a preview and the vision model read it? */
export const readsPreview = (h: Handling): boolean => h.kind === 'PASSPORT' || h.kind === 'GENERAL';
