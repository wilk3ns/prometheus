/**
 * Characters a sender splices into an identifier so that a digit run or an IBAN is not read as one, although a person still reads it as one:
 *  - FILLERS render as nothing (combining grapheme joiner, variation selectors, Hangul and Halfwidth Hangul fillers, the blank Braille cell);
 *  - a combining mark (`\p{M}`) on a base that is not a letter of a mark-bearing script (a digit, a Latin / Greek / Cyrillic letter, a space, the
 *    start of the text) is decoration: after NFKC, every text of the product's languages (az, ru, en) is already composed.
 * A mark on a letter of another script (Devanagari, Arabic, Thai ...) is part of the word and stays. One pass, no look-behind: linear on any input.
 */
const FILLER_POINTS: ReadonlySet<number> = new Set([0x034f, 0x115f, 0x1160, 0x3164, 0x2800, 0xffa0]);
const isFiller = (point: number): boolean => FILLER_POINTS.has(point) || (point >= 0xfe00 && point <= 0xfe0f);
const MARK = /\p{M}/u;
const LETTER = /\p{L}/u;
/** Latin, Greek and Cyrillic: the scripts whose letters (and look-alikes) an identifier is spelled with. */
const IDENTIFIER_SCRIPT = /[A-Za-z\u00c0-\u024f\u0370-\u052f]/u;

export function stripSplicedMarks(text: string): string {
  let out = '';
  let keepMarks = false;
  for (const ch of text) {
    if (isFiller(ch.codePointAt(0) ?? 0)) continue;
    if (MARK.test(ch)) {
      if (keepMarks) out += ch;
      continue;
    }
    keepMarks = LETTER.test(ch) && !IDENTIFIER_SCRIPT.test(ch);
    out += ch;
  }
  return out;
}
