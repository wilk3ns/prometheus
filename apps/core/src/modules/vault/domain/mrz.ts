import { createHmac } from 'node:crypto';

/**
 * ICAO Doc 9303 machine readable zone, deterministic (ENG-T5 5.2). The VLM only TRANSCRIBES the zone; everything decided
 * from it (domestic ID refusal, the 5 check digits, the date of birth, the expiry) is decided here, in code.
 *
 *   TD3 (passport)        2 x 44 characters, first character `P`
 *   TD2 / TD1 (ID cards)  2 x 36 / 3 x 30 characters, first character `I`, `A` or `C`: a DOMESTIC ID (the AZ ID card is `IDAZE...`),
 *                         never a passport: the platform refuses it before any further step.
 */
const WEIGHTS = [7, 3, 1] as const;
const CHARSET = /^[A-Z0-9<]+$/;

export type MrzShape = 'TD3' | 'ID_CARD' | 'UNREADABLE';

/** Upper-cases and strips the whitespace a transcription adds; a character outside `A-Z0-9<` makes the line unusable. */
export function normalizeMrzLines(lines: readonly string[]): string[] | undefined {
  const out = lines.map((l) => l.toUpperCase().replace(/\s+/g, ''));
  return out.every((l) => CHARSET.test(l)) ? out : undefined;
}

export function classifyMrz(lines: readonly string[]): MrzShape {
  const [a, b, c] = lines;
  if (lines.length === 2 && a?.length === 44 && b?.length === 44 && a.startsWith('P')) return 'TD3';
  // TD2 (2 x 36) and TD1 (3 x 30) carry identity documents: refused as a class, whatever else the text says
  if (lines.length === 3 && [a, b, c].every((l) => l?.length === 30) && /^[IAC]/.test(a ?? ''))
    return 'ID_CARD';
  if (lines.length === 2 && a?.length === 36 && b?.length === 36 && /^[IAC]/.test(a)) return 'ID_CARD';
  return 'UNREADABLE';
}

/** Value of one MRZ character: digits as is, `A`-`Z` = 10..35, filler `<` = 0. */
function value(ch: string): number {
  if (ch === '<') return 0;
  const code = ch.charCodeAt(0);
  if (code >= 48 && code <= 57) return code - 48;
  return code - 55;
}

/** The ICAO check digit of `text`: weights 7, 3, 1 repeating, summed, modulo 10. */
export function checkDigit(text: string): number {
  let sum = 0;
  for (let i = 0; i < text.length; i += 1) sum += value(text.charAt(i)) * (WEIGHTS[i % 3] ?? 0);
  return sum % 10;
}

export interface Td3 {
  readonly issuer: string;
  readonly surname: string;
  readonly givenNames: string;
  /** Document number with the filler removed. */
  readonly documentNumber: string;
  readonly nationality: string;
  /** `YYMMDD` as printed. */
  readonly dobYymmdd: string;
  readonly sex: string;
  readonly expiryYymmdd: string;
  readonly checks: {
    readonly documentNumber: boolean;
    readonly dob: boolean;
    readonly expiry: boolean;
    readonly personalNumber: boolean;
    readonly composite: boolean;
  };
}

/** A printed check character is valid when it equals the digit; for an all-filler optional field `<` stands for 0. */
function checkMatches(field: string, printed: string): boolean {
  if (printed === '<') return /^<*$/.test(field);
  return /^[0-9]$/.test(printed) && Number(printed) === checkDigit(field);
}

/** Parses a classified TD3; every check digit is verified, none is trusted. */
export function parseTd3(lines: readonly string[]): Td3 | undefined {
  const [l1, l2] = lines;
  if (classifyMrz(lines) !== 'TD3' || l1 === undefined || l2 === undefined) return undefined;
  const names = l1.slice(5).split('<<');
  const documentNumberField = l2.slice(0, 9);
  const personalField = l2.slice(28, 42);
  const composite = l2.slice(0, 10) + l2.slice(13, 20) + l2.slice(21, 43);
  return {
    issuer: l1.slice(2, 5).replace(/</g, ''),
    surname: (names[0] ?? '').replace(/</g, ' ').trim(),
    givenNames: names.slice(1).join(' ').replace(/</g, ' ').trim(),
    documentNumber: documentNumberField.replace(/</g, ''),
    nationality: l2.slice(10, 13).replace(/</g, ''),
    dobYymmdd: l2.slice(13, 19),
    sex: l2.slice(20, 21),
    expiryYymmdd: l2.slice(21, 27),
    checks: {
      documentNumber: checkMatches(documentNumberField, l2.slice(9, 10)),
      dob: checkMatches(l2.slice(13, 19), l2.slice(19, 20)),
      expiry: checkMatches(l2.slice(21, 27), l2.slice(27, 28)),
      personalNumber: checkMatches(personalField, l2.slice(42, 43)),
      composite: checkMatches(composite, l2.slice(43, 44)),
    },
  };
}

export const allChecksPass = (t: Td3): boolean => Object.values(t.checks).every(Boolean);

/** `dob_iso` (`YYYY-MM-DD`) against the printed `YYMMDD`, century-free and exact. */
export function dobMatches(dobIso: string, dobYymmdd: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(dobIso) && dobIso.slice(2).replace(/-/g, '') === dobYymmdd;
}

/** The expiry `YYMMDD` as an instant: an MRZ expiry is always this century. `undefined` for a date that does not exist. */
export function expiryOf(yymmdd: string): Date | undefined {
  if (!/^\d{6}$/.test(yymmdd)) return undefined;
  const year = 2000 + Number(yymmdd.slice(0, 2));
  const month = Number(yymmdd.slice(2, 4));
  const day = Number(yymmdd.slice(4, 6));
  const at = new Date(Date.UTC(year, month - 1, day));
  return at.getUTCFullYear() === year && at.getUTCMonth() === month - 1 && at.getUTCDate() === day
    ? at
    : undefined;
}

/** `d` plus `months` calendar months in UTC, the day clamped to the target month's last day (Jan 31 + 1 month = Feb 28/29, not Mar 3). */
export function addMonthsUtc(d: Date, months: number): Date {
  const first = new Date(
    Date.UTC(
      d.getUTCFullYear(),
      d.getUTCMonth() + months,
      1,
      d.getUTCHours(),
      d.getUTCMinutes(),
      d.getUTCSeconds(),
      d.getUTCMilliseconds(),
    ),
  );
  const lastDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(d.getUTCDate(), lastDay));
  return first;
}

/** Is the document still valid `minMonths` months after `asOf`? */
export function validForMonths(expiry: Date, asOf: Date, minMonths: number): boolean {
  return expiry.getTime() >= addMonthsUtc(asOf, minMonths).getTime();
}

/**
 * TECH_CONSULT-9 M9: `HMAC_SHA256(pepper, 'icao_mrz:' || ISSUER3 || ':' || DOCNO || ':' || dob_iso)`. The raw zone never enters
 * a `commerce.*` table; the pepper is a secret (`commerce_mrz_pepper`), versioned per row.
 */
export function mrzHmac(pepper: string, issuer: string, documentNumber: string, dobIso: string): string {
  const doc = documentNumber.toUpperCase().replace(/</g, '');
  return createHmac('sha256', pepper)
    .update(`icao_mrz:${issuer.toUpperCase()}:${doc}:${dobIso}`)
    .digest('hex');
}
