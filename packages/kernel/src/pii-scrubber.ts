import { foldDecimalDigits, foldLookalikes } from './fold.js';
import { stripSplicedMarks } from './splice.js';
import { stripInvisible } from './text.js';

/**
 * The pre-database text PII scrubber (TC-19 F-26, ENG-T6 section 4): runs on every inbound Telegram text BEFORE a `content_scrubbed` write
 * or any model call, so a student's FIN, passport number, IBAN or card number never reaches the database or a vendor. Pure. It errs on the
 * side of redacting: a string that merely looks like one of these identifiers is replaced too.
 *
 * The input is read as a person reads it first (`readable`: NFKC, invisible characters, fillers and decorative combining marks removed, every Unicode space a plain space).
 *
 * Order matters: the longest identifiers go first, so a 7-character FIN pattern never carves a piece out of an IBAN.
 *   IBAN      2 letters, 2 digits, then the national part; spaces, hyphens and dots allowed between characters. The match is cut at the
 *             registry length of its country, so the words that follow an IBAN stay; a country outside the table is redacted only up to
 *             the first separator
 *   PAN       13..19 digits (up to three spaces, hyphens, dots, slashes, underscores, colons, plus signs, semicolons, middle dots or bars, or one comma, between them) that
 *             pass the Luhn check
 *   PASSPORT  `AZE` (a space or hyphen allowed) + 8 digits; the 10-digit Russian domestic passport (series and number, spaces allowed:
 *             "45 06 123456"); 9 alphanumerics containing at least one digit, as a whole word
 *   FIN       7 alphanumerics containing at least one digit, as a whole word (the Azerbaijani personal identification number), also
 *             when ONE separator splits it ("1AB 2C3D", "1AB-2C3D", "1AB_2C3D", "1AB.2C3D", two spaces, a line break) and when it is spelled
 *             out character by character ("5 A R X X K 7"). A digit of another script and a Cyrillic look-alike letter inside a short
 *             token are read as the ASCII character they stand for (`foldDecimalDigits`, `foldLookalikes`)
 * The replacement tokens contain no digits.
 */
export interface ScrubResult {
  readonly text: string;
  /** How many of each kind were redacted: counts only, never a value. */
  readonly redactions: Readonly<Record<'iban' | 'pan' | 'passport' | 'fin', number>>;
}

/** IBAN length per country (SWIFT IBAN registry). */
const IBAN_LENGTH: Readonly<Record<string, number>> = {
  AD: 24,
  AE: 23,
  AL: 28,
  AT: 20,
  AZ: 28,
  BA: 20,
  BE: 16,
  BG: 22,
  BH: 22,
  BR: 29,
  BY: 28,
  CH: 21,
  CR: 22,
  CY: 28,
  CZ: 24,
  DE: 22,
  DK: 18,
  DO: 28,
  EE: 20,
  EG: 29,
  ES: 24,
  FI: 18,
  FO: 18,
  FR: 27,
  GB: 22,
  GE: 22,
  GI: 23,
  GL: 18,
  GR: 27,
  GT: 28,
  HR: 21,
  HU: 28,
  IE: 22,
  IL: 23,
  IQ: 23,
  IS: 26,
  IT: 27,
  JO: 30,
  KW: 30,
  KZ: 20,
  LB: 28,
  LC: 32,
  LI: 21,
  LT: 20,
  LU: 20,
  LV: 21,
  MC: 27,
  MD: 24,
  ME: 22,
  MK: 19,
  MR: 27,
  MT: 31,
  MU: 30,
  NL: 18,
  NO: 15,
  PK: 24,
  PL: 28,
  PS: 29,
  PT: 25,
  QA: 29,
  RO: 24,
  RS: 22,
  SA: 24,
  SC: 31,
  SE: 24,
  SI: 19,
  SK: 24,
  SM: 27,
  ST: 25,
  SV: 28,
  TL: 23,
  TN: 24,
  TR: 26,
  UA: 29,
  VA: 22,
  VG: 24,
  XK: 20,
};

/** What a sender puts inside an IBAN: a space, a hyphen or a dot. */
const IBAN_SEPARATOR = /[ .-]/;
const IBAN_SEPARATORS = /[ .-]/g;
const IBAN = /\b[A-Z]{2}\d{2}(?:[ .-]?[A-Z0-9]){11,34}/gi;
/** Between the digits of a card number: up to three spaces, hyphens, dots, slashes, underscores, colons, plus signs, semicolons, middle dots, apostrophes or bars, or one comma. */
const DIGIT_GAP = String.raw`(?:[\s.\-/_:+;\u00b7\u2022'\u2019|\\]{0,3}|,)`;
const PAN_CANDIDATE = new RegExp(String.raw`(?<![\d-])\d(?:${DIGIT_GAP}\d){12,18}(?![\d-])`, 'g');
const AZE_PASSPORT = /\bAZE[ -]?\d{8}\b/gi;
const RU_PASSPORT = /(?<![\d-])\d{2} ?\d{2} ?\d{6}(?![\d-])/g;
const NINE = /\b(?=[A-Z0-9]*\d)[A-Z0-9]{9}\b/gi;
const SEVEN = /\b(?=[A-Z0-9]*\d)[A-Z0-9]{7}\b/gi;
/**
 * Seven characters with ONE separator (up to three of a space, tab, line break, hyphen, dot or underscore) at any inner position ("1AB 2C3D",
 * "1AB-2C3D", "1AB_2C3D", "1AB.2C3D", "1AB  2C3D", "5ARX<newline>XK7"); a lookahead, so overlapping windows are all found. The window is never
 * entered from inside a word: `_` binds like a letter on the outside, so "plan_pro_2027" and "checkout_step_2" are not identifiers.
 */
const SPLIT_SEVEN = new RegExp(
  String.raw`(?=((?<![A-Z0-9_])(?:${Array.from({ length: 6 }, (_, i) => `[A-Z0-9]{${i + 1}}[\\s._-]{1,3}[A-Z0-9]{${6 - i}}`).join('|')})(?![A-Z0-9_])))`,
  'gi',
);
/** Seven characters each set apart by a separator ("5 A R X X K 7"): an identifier spelled out. */
const SPELLED_SEVEN = new RegExp(
  String.raw`(?=((?<![A-Z0-9_])[A-Z0-9](?:[\s._-]{1,2}[A-Z0-9]){6}(?![A-Z0-9_])))`,
  'gi',
);

/**
 * Redacts every split-FIN window that holds a digit. Windows may overlap ("fin 5ARX XK7" holds "fin 5ARX" and "5ARX XK7"): the union is
 * redacted, so no half of the identifier survives (an over-redaction of the neighbouring word is the accepted price).
 */
function redactSplitFins(text: string, onRedact: () => void): string {
  const spans: Array<{ start: number; end: number }> = [];
  for (const m of text.matchAll(SPLIT_SEVEN)) {
    const window = m[1] ?? '';
    if (/\d/.test(window)) spans.push({ start: m.index, end: m.index + window.length });
  }
  for (const m of text.matchAll(SPELLED_SEVEN)) {
    const window = m[1] ?? '';
    // spelled out, a window must read like an identifier: letters AND digits
    if (/\d/.test(window) && /[A-Z]/i.test(window))
      spans.push({ start: m.index, end: m.index + window.length });
  }
  spans.sort((a, b) => a.start - b.start);
  let out = '';
  let cursor = 0;
  let open: { start: number; end: number } | undefined;
  const flush = (): void => {
    if (open === undefined) return;
    out += `${text.slice(cursor, open.start)}[FIN]`;
    cursor = open.end;
    onRedact();
  };
  for (const span of spans) {
    if (open !== undefined && span.start < open.end) open.end = Math.max(open.end, span.end);
    else {
      flush();
      open = { ...span };
    }
  }
  flush();
  return out + text.slice(cursor);
}

export function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

/** Index just past the IBAN inside a candidate match: its country's length in characters (spaces not counted), or the first space. */
function ibanEnd(match: string): number {
  const expected = IBAN_LENGTH[match.slice(0, 2).toUpperCase()];
  if (expected === undefined) {
    const space = match.search(IBAN_SEPARATOR);
    return space === -1 ? match.length : space;
  }
  let counted = 0;
  for (let i = 0; i < match.length; i += 1) {
    if (!IBAN_SEPARATOR.test(match[i] ?? '')) counted += 1;
    if (counted === expected) return i + 1;
  }
  return match.length;
}

/** Every IBAN (spaces, hyphens and dots allowed between its characters) replaced by `[IBAN]`; the words that follow it stay. */
export function redactIbans(input: string, onRedact: () => void): string {
  return input.replace(IBAN, (match) => {
    const end = ibanEnd(match);
    const length = match.slice(0, end).replace(IBAN_SEPARATORS, '').length;
    if (length < 15 || length > 34) return match;
    onRedact();
    return `[IBAN]${match.slice(end)}`;
  });
}

/**
 * The text as a person reads it, before any pattern runs: NFKC folds full-width and compatibility forms, the invisible characters a sender splices
 * into an identifier are removed, every Unicode space (NBSP, U+202F, thin space, ...) is a plain space, a digit of another script is its ASCII digit.
 */
function readable(input: string): string {
  return foldDecimalDigits(
    stripSplicedMarks(stripInvisible(input.normalize('NFKC'))).replace(/\p{Zs}/gu, ' '),
  );
}

export function scrubText(input: string): ScrubResult {
  const redactions = { iban: 0, pan: 0, passport: 0, fin: 0 };
  // a Cyrillic look-alike inside an identifier is read as the ASCII character it stands for
  let text = redactIbans(foldLookalikes(readable(input)), () => {
    redactions.iban += 1;
  });
  text = text.replace(PAN_CANDIDATE, (match) => {
    const digits = match.replace(/\D/g, '');
    if (digits.length < 13 || digits.length > 19 || !luhnValid(digits)) return match;
    redactions.pan += 1;
    return '[CARD]';
  });
  text = text.replace(AZE_PASSPORT, () => {
    redactions.passport += 1;
    return '[PASSPORT]';
  });
  text = text.replace(RU_PASSPORT, () => {
    redactions.passport += 1;
    return '[PASSPORT]';
  });
  text = text.replace(NINE, () => {
    redactions.passport += 1;
    return '[PASSPORT]';
  });
  text = text.replace(SEVEN, () => {
    redactions.fin += 1;
    return '[FIN]';
  });
  text = redactSplitFins(text, () => {
    redactions.fin += 1;
  });
  return { text, redactions };
}
