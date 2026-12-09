import type { Finding } from './types.js';

/**
 * Month names (en / az / ru). Latin and Cyrillic names are matched as a whole word, with the suffixed spellings Azerbaijani and Russian
 * add (`iyulun`, `июля`, `июлю`): the stem plus at most 4 letters.
 */
const MONTH_STEMS: ReadonlyArray<readonly [string, number]> = [
  ['january', 1],
  ['jan', 1],
  ['yanvar', 1],
  ['январ', 1],
  ['february', 2],
  ['feb', 2],
  ['fevral', 2],
  ['феврал', 2],
  ['march', 3],
  ['mar', 3],
  ['mart', 3],
  ['март', 3],
  ['april', 4],
  ['apr', 4],
  ['aprel', 4],
  ['апрел', 4],
  ['may', 5],
  ['mayın', 5],
  ['мая', 5],
  ['май', 5],
  ['june', 6],
  ['jun', 6],
  ['iyun', 6],
  ['июн', 6],
  ['july', 7],
  ['jul', 7],
  ['iyul', 7],
  ['июл', 7],
  ['august', 8],
  ['aug', 8],
  ['avqust', 8],
  ['август', 8],
  ['september', 9],
  ['sept', 9],
  ['sep', 9],
  ['sentyabr', 9],
  ['сентябр', 9],
  ['october', 10],
  ['oct', 10],
  ['oktyabr', 10],
  ['октябр', 10],
  ['november', 11],
  ['nov', 11],
  ['noyabr', 11],
  ['ноябр', 11],
  ['december', 12],
  ['dec', 12],
  ['dekabr', 12],
  ['декабр', 12],
];

/** Short English forms (`mar`, `may`, `sep`) must be the whole word; the longer stems may carry an Azerbaijani or Russian case suffix. */
const EXACT_ONLY: ReadonlySet<string> = new Set([
  'jan',
  'feb',
  'mar',
  'apr',
  'may',
  'jun',
  'jul',
  'aug',
  'sep',
  'sept',
  'oct',
  'nov',
  'dec',
]);
const CASE_SUFFIX =
  /^(?:ın|in|un|ün|ı|i|u|ü|a|ə|dan|dən|tan|tən|dək|da|də|ta|tə|ya|yə|d[uüıi]r|d[uüıi]|а|я|ь|е|у|ю|ом|ем|ы|и)$/u;

function monthOf(word: string): number | undefined {
  const w = word.toLowerCase().replace(/\.$/, '');
  for (const [stem, month] of MONTH_STEMS) {
    if (w === stem) return month;
    if (!EXACT_ONLY.has(stem) && w.startsWith(stem) && CASE_SUFFIX.test(w.slice(stem.length))) return month;
  }
  return undefined;
}

const ORDINAL = '(?:st|nd|rd|th|-?(?:ci|cı|cu|cü|inci|ıncı|uncu|üncü)|-?(?:го|е|ое|ого))?';
const WORDS = '[\\p{L}]{3,12}\\.?';
const YEAR = '(?:[\\s/-]?(?:,\\s?)?(\\d{4}))?';
// `15 July`, `15th of July 2027`, `15 июля`, `15-ci iyul`, `20-Jul-2027`, `20/Jul`, and `July 15`, `July 15, 2027`, `July20`, `july-20`
const DAY_FIRST = new RegExp(`(?<![\\d.])(\\d{1,2})${ORDINAL}[\\s/-]?(?:of\\s)?(${WORDS})${YEAR}`, 'giu');
const MONTH_FIRST = new RegExp(`(${WORDS})[\\s-]?(\\d{1,2})${ORDINAL}(?!\\d)${YEAR}`, 'giu');
// year first with one separator kept throughout: `2027-07-20`, `2027/07/20`, `2027.07.20`
const ISO = /(?<![\d.])((?:19|20|21)\d{2})([-/.])(\d{1,2})\2(\d{1,2})(?![\d])/g;
// numeric: dd.mm.yyyy / dd.mm.yy (any), dd.mm (any day, a TWO-digit month: `5.03`, `15.07`, `03.05`), d.m with a two-digit day (`15.7`); a
// single digit before and after the dot (`3.5`, `6.5`) is a score. dd/mm and dd/mm/yyyy, dd-mm-yyyy, and the space-grouped `20. 07. 2027`.
const DOTTED_FULL = /(?<![\d.])(\d{1,2})\.(\d{1,2})\.(\d{2,4})(?![\d])/g;
const DOTTED_SHORT = /(?<![\d.,])(\d{1,2})\.(\d{1,2})(?!\d|\.\d)/g;
const SLASHED = /(?<![\d/])(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?(?![\d/])/g;
const DASHED = /(?<![\d-])(\d{1,2})-(\d{1,2})-(\d{4})(?![\d-])/g;
const SPACED = /(?<![\d.,])(\d{1,2})(?:\s?\.\s?|\s)(\d{1,2})(?:\s?\.\s?|\s)(20\d{2})(?!\d)/g;
// `due 20 07`, `deadline 20-07`: two TWO-digit numbers and nothing else; read as a date only next to a deadline word (see `DEADLINE_WORD`)
const TWO_PART = /(?<![\d.,/-])(\d{2})[\s-](\d{2})(?![\d.,/-]|\s\d)/g;
const DEADLINE_WORD =
  /(?<![\p{L}])(?:due|deadline|by|until|till|before|closes?|closing|apply|applications?|submit\p{L}*|last\s+day|срок\p{L}*|до|дедлайн\p{L}*|подач\p{L}*|müddət\p{L}*|son\s+tarix\p{L}*|qədər|tarix\p{L}*|bitir\p{L}*)(?![\p{L}])/iu;
const DEADLINE_REACH = 20;
/** A two-part number followed by a unit is a range of days, documents or points, not a date. */
const RANGE_UNIT_AFTER =
  /^\s?(?:%|days?|weeks?|months?|years?|hours?|ects|credits?|points?|students?|documents?|places?|seats?|дн\p{L}*|недел\p{L}*|месяц\p{L}*|лет\b|год\p{L}*|gün\p{L}*|həftə\p{L}*|ay\b|il\b)/iu;
/** A short dotted token that is a score or a measure, not a date: `IELTS 6.5`, `GPA 3.05`, `12.5 ECTS`, `12.5%`. */
const SCORE_BEFORE =
  /(?:ielts|toefl|pte|duolingo|gpa|cgpa|band|score|level|grade|cefr|gre|gmat|sat|балл\p{L}*|оценк\p{L}*|bal|skor|nəticə)\s*[:=]?\s*$/iu;
const MEASURE_AFTER =
  /^\s?(?:%|ects|credits?|points?|кредит\p{L}*|балл\p{L}*|kredit\p{L}*|bal\b|eur\b|usd\b)/iu;

export interface WrittenDate {
  readonly year: number | undefined;
  readonly month: number;
  readonly day: number;
  /** Read as month/day because day/month is impossible (`3/15/2027`): never entailed, the reader may take another order. */
  readonly usOrder?: boolean;
  readonly start: number;
  readonly end: number;
}

const pad = (n: number): string => String(n).padStart(2, '0');
const valid = (month: number, day: number): boolean => month >= 1 && month <= 12 && day >= 1 && day <= 31;
const fullYear = (written: string | undefined): number | undefined => {
  if (written === undefined) return undefined;
  const n = Number(written);
  return written.length === 2 ? 2000 + n : n;
};

/** Every date written in a (normalised) text, with its span. */
export function writtenDates(text: string): WrittenDate[] {
  const out: WrittenDate[] = [];
  const add = (
    m: RegExpMatchArray,
    year: number | undefined,
    month: number,
    day: number,
    usOrder = false,
  ): void => {
    const start = m.index ?? 0;
    if (valid(month, day))
      out.push({ year, month, day, start, end: start + m[0].length, ...(usOrder ? { usOrder } : {}) });
  };
  /** `first` and `second` as day and month; when that is impossible but month and day is possible (`3/15/2027`, `12.31`) the US order, never entailed. */
  const addDayMonth = (
    m: RegExpMatchArray,
    first: number,
    second: number,
    year: number | undefined,
    usOrderAllowed = true,
  ): void => {
    if (valid(second, first)) add(m, year, second, first);
    else if (usOrderAllowed) add(m, year, first, second, true);
  };
  for (const m of text.matchAll(ISO)) add(m, Number(m[1]), Number(m[3]), Number(m[4]));
  for (const m of text.matchAll(DOTTED_FULL)) addDayMonth(m, Number(m[1]), Number(m[2]), fullYear(m[3]));
  for (const m of text.matchAll(DASHED)) addDayMonth(m, Number(m[1]), Number(m[2]), fullYear(m[3]));
  for (const m of text.matchAll(SPACED)) addDayMonth(m, Number(m[1]), Number(m[2]), fullYear(m[3]));
  for (const m of text.matchAll(DOTTED_SHORT)) {
    const [, d = '', mo = ''] = m;
    const twoDigitMonth = mo.length === 2;
    const twoDigitDay = d.length === 2;
    if (!twoDigitMonth && !twoDigitDay) continue; // `3.5`, `6.5`: a score
    const at = m.index ?? 0;
    if (SCORE_BEFORE.test(text.slice(Math.max(0, at - 16), at))) continue;
    if (MEASURE_AFTER.test(text.slice(at + m[0].length, at + m[0].length + 12))) continue;
    addDayMonth(m, Number(d), Number(mo), undefined, twoDigitDay && twoDigitMonth);
  }
  for (const m of text.matchAll(TWO_PART)) {
    const at = m.index ?? 0;
    const near = `${text.slice(Math.max(0, at - DEADLINE_REACH), at)}|${text.slice(at + m[0].length, at + m[0].length + DEADLINE_REACH)}`;
    if (
      !DEADLINE_WORD.test(near) ||
      RANGE_UNIT_AFTER.test(text.slice(at + m[0].length, at + m[0].length + 12))
    )
      continue;
    addDayMonth(m, Number(m[1]), Number(m[2]), undefined);
  }
  for (const m of text.matchAll(SLASHED)) addDayMonth(m, Number(m[1]), Number(m[2]), fullYear(m[3]));
  for (const m of text.matchAll(DAY_FIRST)) {
    const month = monthOf(m[2] ?? '');
    if (month !== undefined) add(m, fullYear(m[3]), month, Number(m[1]));
  }
  for (const m of text.matchAll(MONTH_FIRST)) {
    const month = monthOf(m[1] ?? '');
    if (month !== undefined) add(m, fullYear(m[3]), month, Number(m[2]));
  }
  return out;
}

/** The text with every written date blanked (the bare-number scan of the money detector must not read `15` of `15 July` as a figure). */
export function withoutDates(text: string): string {
  const chars = [...text];
  for (const d of writtenDates(text))
    for (let i = d.start; i < d.end && i < chars.length; i += 1) chars[i] = ' ';
  return chars.join('');
}

/** `YYYY-MM-DD` (with a year) and `MM-DD` (any year) keys of the dates written in `text`: how facts are stored. */
export function dateFactKeys(text: string): string[] {
  return writtenDates(text)
    .filter((d) => d.usOrder !== true)
    .flatMap((d) => [
      `${pad(d.month)}-${pad(d.day)}`,
      ...(d.year === undefined ? [] : [`${d.year}-${pad(d.month)}-${pad(d.day)}`]),
    ]);
}

/**
 * INTAKE: any date is a finding. COUNSELOR: a date with a year must equal a fact date of that year; a date without a year must match the
 * month and day of some fact date; a date only readable as month/day (`3/15/2027`) is never entailed.
 */
export function findDateFindings(normalized: string, facts: ReadonlySet<string>, entail: boolean): Finding[] {
  const dates = writtenDates(normalized);
  if (dates.length === 0) return [];
  if (!entail) return [{ kind: 'DATE', code: 'DATE_NOT_ALLOWED' }];
  const unproven = dates.some((d) =>
    d.usOrder === true
      ? true
      : d.year === undefined
        ? !facts.has(`${pad(d.month)}-${pad(d.day)}`)
        : !facts.has(`${d.year}-${pad(d.month)}-${pad(d.day)}`),
  );
  return unproven ? [{ kind: 'DATE', code: 'DATE_NOT_ENTAILED' }] : [];
}
