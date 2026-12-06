/**
 * Deterministic name comparison across scripts (ENG-T5 5.2): the applicant typed a Latin name, the passport prints it in the
 * ICAO transliteration of AZ / TR / RU, and the VLM transcribed it. Both are folded to one comparable skeleton; a model never
 * judges a name match. `Ə` has two common renderings (`A`, `E`), so a token folds to a SET of candidates.
 */
const CYRILLIC: Readonly<Record<string, string>> = {
  А: 'A',
  Б: 'B',
  В: 'V',
  Г: 'G',
  Д: 'D',
  Е: 'E',
  Ё: 'E',
  Ж: 'ZH',
  З: 'Z',
  И: 'I',
  Й: 'I',
  К: 'K',
  Л: 'L',
  М: 'M',
  Н: 'N',
  О: 'O',
  П: 'P',
  Р: 'R',
  С: 'S',
  Т: 'T',
  У: 'U',
  Ф: 'F',
  Х: 'KH',
  Ц: 'TS',
  Ч: 'CH',
  Ш: 'SH',
  Щ: 'SHCH',
  Ъ: 'IE',
  Ы: 'Y',
  Ь: '',
  Э: 'E',
  Ю: 'IU',
  Я: 'IA',
};
/** Latin letters of AZ / TR that carry a diacritic (ICAO folds each to its base letter). */
const LATIN: Readonly<Record<string, string>> = {
  Ç: 'C',
  Ş: 'S',
  Ğ: 'G',
  İ: 'I',
  I: 'I',
  Ö: 'O',
  Ü: 'U',
  Â: 'A',
  Î: 'I',
  Û: 'U',
};
/** Digraph spellings collapse to one symbol so `SH`/`S`-style variants of one sound compare equal. */
const DIGRAPHS: ReadonlyArray<readonly [RegExp, string]> = [
  [/SHCH/g, 'S'],
  [/SH/g, 'S'],
  [/CH/g, 'C'],
  [/KH/g, 'X'],
  [/ZH/g, 'J'],
  [/TS/g, 'C'],
  [/GH/g, 'G'],
  [/IE/g, 'I'],
  [/IU/g, 'U'],
  [/IA/g, 'A'],
  [/Y/g, 'I'],
  [/W/g, 'V'],
];

function toAscii(token: string, schwa: 'A' | 'E'): string {
  let out = '';
  for (const ch of token.toLocaleUpperCase('tr')) {
    if (ch === 'Ə') out += schwa;
    else out += CYRILLIC[ch] ?? LATIN[ch] ?? ch;
  }
  return out.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function skeleton(ascii: string): string {
  let s = ascii.replace(/[^A-Z]/g, '');
  for (const [re, to] of DIGRAPHS) s = s.replace(re, to);
  return s.replace(/(.)\1+/g, '$1'); // MM / LL: a doubled letter is one sound
}

/** Every comparable skeleton of one name token. */
function candidates(token: string): ReadonlySet<string> {
  return new Set([skeleton(toAscii(token, 'A')), skeleton(toAscii(token, 'E'))]);
}

function tokens(name: string): string[] {
  return name
    .replace(/[<,.'`-]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length > 0);
}

/**
 * True iff EVERY token of the applicant's Latin name appears among the zone's surname + given-name tokens. Order and extra
 * zone tokens (a second given name) do not matter; a missing or different token is a mismatch.
 */
export function nameMatchesZone(
  fullNameLatin: string,
  zone: { readonly surname: string; readonly givenNames: string },
): boolean {
  const zoneSkeletons = tokens(`${zone.surname} ${zone.givenNames}`).flatMap((t) => [...candidates(t)]);
  const mine = tokens(fullNameLatin);
  if (mine.length === 0) return false;
  return mine.every((t) => [...candidates(t)].some((c) => c !== '' && zoneSkeletons.includes(c)));
}
