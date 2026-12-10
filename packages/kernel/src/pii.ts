import { foldDecimalDigits, foldLookalikes } from './fold.js';
import { luhnValid, redactIbans, scrubText } from './pii-scrubber.js';
import { stripSplicedMarks } from './splice.js';
import { stripInvisible } from './text.js';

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
  const swap = (text: string, pattern: RegExp, kind: SensitiveKind, token: string): string =>
    text.replace(pattern, () => {
      kinds.add(kind);
      return token;
    });
  // NFKC folds full-width and compatibility forms; the invisible characters a sender splices into an identifier are removed
  // (digits of other scripts, Arabic-Indic and Devanagari, are read as the ASCII digits they stand for)
  let text = foldDecimalDigits(stripSplicedMarks(stripInvisible(input.normalize('NFKC'))));
  text = swap(text, JWT, 'JWT', '[TOKEN]');
  text = swap(text, URL_OR_PAY_PATH, 'LINK', '[LINK]');
  text = swap(text, MRZ, 'MRZ', '[MRZ]');
  text = swap(text, EMAIL, 'EMAIL', '[EMAIL]');
  text = swap(text, PASSWORD, 'PASSWORD', '[SECRET]');
  text = swap(text, CVV, 'CVV', '[CVV]');
  // an IBAN before the digit runs below: they would carve its digit tail out of "AZ21 NABZ 0000 ..." and leave the bank prefix
  text = redactIbans(foldLookalikes(text), () => kinds.add('IBAN'));
  // a run of nine or more digits is a phone number or a card number: read FIRST (the msg scrubber's FIN rule would otherwise carve a piece out
  // of a spaced phone number and leave the rest), and a Luhn-valid run of 13..19 digits is named a card
  text = text.replace(PHONE, (match) => {
    const digits = match.replace(/\D/g, '');
    if (digits.length < 9) return match;
    if (digits.length >= 13 && digits.length <= 19 && luhnValid(digits)) {
      kinds.add('CARD');
      return '[CARD]';
    }
    kinds.add('PHONE');
    return '[PHONE]';
  });
  const scrubbed = scrubText(text);
  text = scrubbed.text;
  if (scrubbed.redactions.iban > 0) kinds.add('IBAN');
  if (scrubbed.redactions.pan > 0) kinds.add('CARD');
  if (scrubbed.redactions.passport > 0) kinds.add('PASSPORT');
  if (scrubbed.redactions.fin > 0) kinds.add('FIN');
  text = swap(text, LONG_DIGITS, 'PHONE', '[NUMBER]');
  return { text, kinds: [...kinds] };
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
