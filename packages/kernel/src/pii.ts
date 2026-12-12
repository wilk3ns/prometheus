import type { PunctuationReading } from './shadow-text.js';
import { ibanRanges, identifierShadow, luhnValid, scrubShadow } from './pii-scrubber.js';

/**
 * Pure redaction of everything that must never reach a feedback table or an analytics table (ENG-T6 5.2 `fb` scrubber and `tel`
 * `assertZeroPiiOrSecrets`; one implementation, two callers). It errs on the side of redacting.
 *
 * Kinds, in the order they are applied (the longest and most structured first):
 *   JWT / bearer tokens, links (a `/p/<capability>` parent-pay path, any URL), MRZ lines, e-mail addresses, password statements, CVV / CVC
 *   statements, then the msg scrubber's IBAN, card number (Luhn), passport and FIN, then phone numbers and any other run of nine or more digits.
 * Replacement tokens contain no digits.
 */
export type SensitiveKind =
  'JWT' | 'LINK' | 'MRZ' | 'EMAIL' | 'PASSWORD' | 'CVV' | 'IBAN' | 'CARD' | 'PASSPORT' | 'FIN' | 'PHONE';

export interface RedactedText {
  readonly text: string;
  /** Which kinds were found (never a value). */
  readonly kinds: readonly SensitiveKind[];
}

const JWT =
  /\b(?:eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]*)?|Bearer\s+[A-Za-z0-9._~+/-]{16,}=*)/gi;
const URL_OR_PAY_PATH =
  /(?:(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`)\]]+|(?<![\p{L}\p{N}])\/p\/[^\s<>"'`)\]?#]+)/giu;
/** An MRZ line: 24 or more of `A-Z 0-9 <` that holds a filler `<`. */
const MRZ = /(?<![A-Z0-9<])(?=[A-Z0-9<]*<)[A-Z0-9<]{24,}(?![A-Z0-9<])/g;
/** A match starts at the start of a local-part run (the lookbehind), so a long run without an `@` is read once, not once per start position. */
const EMAIL = /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/gu;
const PASSWORD =
  /(?<![\p{L}])(?:passwords?|passwd|pwd|passcode|pin\s?code|парол\p{L}*|пин[- ]?код|parol\p{L}*|şifr\p{L}*|sifr\p{L}*)(?![\p{L}])\s*(?:is|are|was|:|=|-|—|идет|это|budur|dir)?\s*[^\s,;]{1,64}/giu;
const CVV =
  /(?<![\p{L}])(?:cvv2?|cvc2?|csc|cid|security\s+code|код\s+безопасности|təhlükəsizlik\s+kodu)(?![\p{L}])\s*(?:code|is|:|=|#|-)?\s*\d{3,4}(?!\d)/giu;
/** Between the digits of a phone or card number: up to three spaces, brackets, dots, hyphens, slashes, underscores, middle dots, apostrophes or bars, or one comma. */
const DIGIT_GAP = String.raw`(?:[\s().\-/_\u00b7\u2022'\u2019|\\]{0,3}|,)`;
const PHONE = new RegExp(String.raw`(?<![\p{L}\p{N}])\+?\(?\d(?:${DIGIT_GAP}\d){8,}(?![\p{L}\p{N}])`, 'gu');
const LONG_DIGITS = /\d{9,}/g;

/** The text with every sensitive substring replaced by a digit-free token, and the kinds that were found. */
export function redactSensitiveText(input: string): RedactedText {
  const kinds = new Set<SensitiveKind>();
  // both readings of a non-ASCII punctuation mark (nothing, then a separator): the second pass reads what the first left
  let text = input;
  for (const reading of ['JOIN', 'SPACE'] as const) {
    const pass = redactPass(text, reading);
    text = pass.text;
    for (const kind of pass.kinds) kinds.add(kind);
  }
  return { text, kinds: [...kinds] };
}

function redactPass(input: string, reading: PunctuationReading): RedactedText {
  const kinds = new Set<SensitiveKind>();
  // every pattern runs on a shadow copy (NFD without marks, private-use and object-replacement characters; non-ASCII punctuation is a space; digits of
  // other scripts are ASCII) and a redaction replaces the span of the original behind the match (`shadow-text.ts`)
  let sh = identifierShadow(input, reading);
  const swap = (pattern: RegExp, kind: SensitiveKind, token: string): void => {
    sh = sh.replace(pattern, () => {
      kinds.add(kind);
      return token;
    });
  };
  swap(JWT, 'JWT', '[TOKEN]');
  swap(URL_OR_PAY_PATH, 'LINK', '[LINK]');
  swap(MRZ, 'MRZ', '[MRZ]');
  swap(EMAIL, 'EMAIL', '[EMAIL]');
  swap(PASSWORD, 'PASSWORD', '[SECRET]');
  swap(CVV, 'CVV', '[CVV]');
  // an IBAN before the digit runs below: they would carve its digit tail out of "AZ21 NABZ 0000 ..." and leave the bank prefix
  const ibans = ibanRanges(sh.text);
  if (ibans.length > 0) kinds.add('IBAN');
  sh = sh.replaceRanges(ibans);
  // a run of nine or more digits is a phone number or a card number: read FIRST (the msg scrubber's FIN rule would otherwise carve a piece out
  // of a spaced phone number and leave the rest), and a Luhn-valid run of 13..19 digits is named a card
  sh = sh.replace(PHONE, (m) => {
    const digits = m[0].replace(/\D/g, '');
    if (digits.length < 9) return undefined;
    if (digits.length >= 13 && digits.length <= 19 && luhnValid(digits)) {
      kinds.add('CARD');
      return '[CARD]';
    }
    kinds.add('PHONE');
    return '[PHONE]';
  });
  const redactions = { iban: 0, pan: 0, passport: 0, fin: 0 };
  sh = scrubShadow(sh, redactions);
  if (redactions.iban > 0) kinds.add('IBAN');
  if (redactions.pan > 0) kinds.add('CARD');
  if (redactions.passport > 0) kinds.add('PASSPORT');
  if (redactions.fin > 0) kinds.add('FIN');
  swap(LONG_DIGITS, 'PHONE', '[NUMBER]');
  return { text: sh.render(), kinds: [...kinds] };
}

/** Whether `text` holds anything `redactSensitiveText` would remove. */
export function containsSensitiveText(text: string): boolean {
  return redactSensitiveText(text).kinds.length > 0;
}

/** The first `max` Unicode code points of `text` (a surrogate pair is never cut). */
export function truncateCodePoints(text: string, max: number): string {
  const points = [...text];
  return points.length <= max ? text : points.slice(0, max).join('');
}
