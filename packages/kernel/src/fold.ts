/**
 * Folds that let a detector which reads ASCII see what a person sees: a digit of another script (Arabic-Indic, Devanagari, Bengali, ...) and a
 * Cyrillic letter that is drawn like a Latin one. Both are used by the identifier scrubber (`pii-scrubber.ts`, `pii.ts`) so that a card number in
 * Arabic-Indic digits and `1АВ2С3D` are redacted exactly like their ASCII spellings.
 */
const ND = /\p{Nd}/u;
let digitValues: ReadonlyMap<number, string> | undefined;

/** The ASCII value of every non-ASCII decimal digit (`\p{Nd}`): the digits of Unicode come in runs of ten, the run start is zero. Built once. */
function digitTable(): ReadonlyMap<number, string> {
  if (digitValues !== undefined) return digitValues;
  const table = new Map<number, string>();
  let runStart = -1;
  let runLength = 0;
  const flush = (): void => {
    // a run that is not a whole number of tens is not understood: its digits stay as they are
    if (runLength > 0 && runLength % 10 === 0)
      for (let i = 0; i < runLength; i += 1) table.set(runStart + i, String(i % 10));
    runLength = 0;
  };
  for (let cp = 0x80; cp <= 0x1ffff; cp += 1) {
    if (ND.test(String.fromCodePoint(cp))) {
      if (runLength === 0) runStart = cp;
      runLength += 1;
    } else flush();
  }
  flush();
  digitValues = table;
  return table;
}

/** Every Unicode decimal digit as its ASCII digit. */
export function foldDecimalDigits(text: string): string {
  if (!/\P{ASCII}/u.test(text)) return text;
  const table = digitTable();
  return text.replace(/\p{Nd}/gu, (ch) => table.get(ch.codePointAt(0) ?? 0) ?? ch);
}

/** Cyrillic letters that are drawn like a Latin letter (and are typed in place of it to dodge a detector). */
const LOOKALIKES: Readonly<Record<string, string>> = {
  А: 'A',
  В: 'B',
  Е: 'E',
  К: 'K',
  М: 'M',
  Н: 'H',
  О: 'O',
  Р: 'P',
  С: 'C',
  Т: 'T',
  Х: 'X',
  У: 'Y',
  а: 'a',
  в: 'b',
  е: 'e',
  к: 'k',
  м: 'm',
  н: 'h',
  о: 'o',
  р: 'p',
  с: 'c',
  т: 't',
  х: 'x',
  у: 'y',
};
const HAS_LOOKALIKE = /[АВЕКМНОРСТХУавекмнорстху]/u;
const LOOKALIKE = /[АВЕКМНОРСТХУавекмнорстху]/gu;
const TOKEN = /[\p{L}\p{N}]+/gu;
/** An identifier is short: a longer token is a word or a sentence run together, never folded. */
const MAX_TOKEN_CHARS = 9;

/**
 * An identifier typed with Cyrillic look-alikes (`1АВ2С3D`): an alphanumeric token of at most nine characters that holds an ASCII digit, at least
 * one look-alike and no other non-ASCII letter is read as its Latin spelling. Words (no digit) and every other token are left as they are.
 */
export function foldLookalikes(text: string): string {
  if (!HAS_LOOKALIKE.test(text)) return text;
  return text.replace(TOKEN, (token) => {
    if ([...token].length > MAX_TOKEN_CHARS || !/[0-9]/u.test(token)) return token;
    const latin = token.replace(LOOKALIKE, (c) => LOOKALIKES[c] ?? c);
    return latin === token || /\P{ASCII}/u.test(latin) ? token : latin;
  });
}

/** Greek letters (and the dotless Latin i) that are drawn like a Latin letter: one code point to one ASCII letter, never a digit. */
const CONFUSABLE_LETTERS: Readonly<Record<string, string>> = {
  Α: 'A',
  Β: 'B',
  Ε: 'E',
  Ζ: 'Z',
  Η: 'H',
  Ι: 'I',
  Κ: 'K',
  Μ: 'M',
  Ν: 'N',
  Ο: 'O',
  Ρ: 'P',
  Τ: 'T',
  Υ: 'Y',
  Χ: 'X',
  ο: 'o',
  ι: 'i',
  κ: 'k',
  ν: 'v',
  ρ: 'p',
  υ: 'u',
  χ: 'x',
  ı: 'i',
};

/** The ASCII letter a Greek look-alike or the dotless i stands for (a single code point), or `undefined`. */
export function foldConfusableLetter(letter: string): string | undefined {
  return CONFUSABLE_LETTERS[letter];
}
