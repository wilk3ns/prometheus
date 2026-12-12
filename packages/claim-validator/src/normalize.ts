/** Format (Cf) and control characters: invisible, so a model or a pasted source can put them anywhere (`ht\u200Btps://`, a BiDi override). */
const INVISIBLE = /[\p{Cf}\p{Cc}]/gu;
/** Every dash-like character a model's typography produces (hyphen, non-breaking hyphen, figure dash, en and em dash, minus sign, small and full-width hyphen-minus). */
const DASHES = /[‐-―−﹘﹣－]/g;
const ND = /\p{Nd}/u;
const NON_ASCII_DIGIT = /[^\u0030-\u0039]/u;

/** The digit value of every non-ASCII decimal digit (`\p{Nd}`): the digits of Unicode come in runs of ten, the run start is zero. Built once. */
let digitValues: ReadonlyMap<number, string> | undefined;
function digitTable(): ReadonlyMap<number, string> {
  if (digitValues !== undefined) return digitValues;
  const table = new Map<number, string>();
  let runStart = -1;
  let runLength = 0;
  const flush = (): void => {
    // a run that is not a whole number of tens is not understood: its digits stay in the text and are refused by `hasForeignDigit`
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

/** Every Unicode decimal digit (Arabic-Indic, Devanagari, Bengali, ...) as its ASCII digit, so one set of detectors reads them all. */
export function foldDigits(text: string): string {
  if (!/\P{ASCII}/u.test(text)) return text;
  const table = digitTable();
  return text.replace(/\p{Nd}/gu, (ch) => table.get(ch.codePointAt(0) ?? 0) ?? ch);
}

/** A decimal digit that is not `0-9` and survived the fold: fail closed, the detectors cannot read it. */
export function hasForeignDigit(normalized: string): boolean {
  for (const ch of normalized.match(/\p{Nd}/gu) ?? []) if (NON_ASCII_DIGIT.test(ch)) return true;
  return false;
}

/**
 * The one text every detector reads: NFKC (full-width forms, compatibility digits and letters), every other Unicode decimal digit folded to
 * ASCII, invisible characters removed (a newline and a tab become a space first, so removing a control never glues two words), and the
 * ideographic full stops mapped to `.`, every dash variant mapped to `-`.
 */
export function normalizeReply(text: string): string {
  return foldDigits(
    text
      .normalize('NFKC')
      .replace(/[\t\n\r\u2028\u2029]/g, ' ')
      .replace(INVISIBLE, '')
      .replace(/[\u3002\uff0e\uff61]/g, '.')
      // the fraction slash and the division slash are a `/`; a middle dot or bullet between two digits is a dot ("20·07·2027")
      .replace(/[\u2044\u2215]/g, '/')
      .replace(/(?<=\d)[\u00b7\u2022\u2027](?=\d)/g, '.')
      .replace(DASHES, '-'),
  );
}
