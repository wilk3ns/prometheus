import { withoutDates, writtenDates } from './dates.js';
import type { Finding } from './types.js';

/** Every currency sign (`\p{Sc}`: € $ £ ¥ ₹ ₽ ₸ ₼ ₺ ...). */
const SYMBOL = '\\p{Sc}';
/**
 * ISO 4217 alphabetic codes. Codes that are also common English words (ALL, TOP, PEN, MAD, SOS, CUP, BOB, MOP, KIP) are left out: they are
 * only judged by their spelled name (`lek`, `dirham`, ...), so a sentence like "all 5 universities" is not an amount.
 */
const ISO_CODES =
  'aed|afn|amd|ang|aoa|ars|aud|awg|azn|bam|bbd|bdt|bgn|bhd|bif|bmd|bnd|brl|bsd|btn|bwp|byn|bzd|cad|cdf|chf|clp|cny|cop|crc|cve|czk|djf|dkk|dop|dzd|egp|ern|etb|eur|fjd|fkp|gbp|gel|ghs|gip|gmd|gnf|gtq|gyd|hkd|hnl|htg|huf|idr|ils|inr|iqd|irr|isk|jmd|jod|jpy|kes|kgs|khr|kmf|kpw|krw|kwd|kyd|kzt|lbp|lkr|lrd|lsl|lyd|mdl|mga|mkd|mmk|mnt|mru|mur|mvr|mwk|mxn|myr|mzn|nad|ngn|nio|nok|npr|nzd|omr|pab|pgk|php|pkr|pln|pyg|qar|ron|rsd|rub|rwf|sar|sbd|scr|sdg|sek|sgd|shp|sle|srd|ssp|stn|syp|szl|thb|tjs|tmt|tnd|try|ttd|twd|tzs|uah|ugx|usd|uyu|uzs|ves|vnd|vuv|wst|xaf|xcd|xof|xpf|yer|zar|zmw|zwl|rmb';
/** Currency names in az / ru / en (and the CJK names of the dollar, euro, pound, yen and yuan); a stem may carry a case suffix. */
const CURRENCY_NAMES =
  'euro\\p{L}*|avro\\p{L}*|евро|dollar\\p{L}*|dolar\\p{L}*|долл\\p{L}*|manat\\p{L}*|манат\\p{L}*|руб\\p{L}*|lira\\p{L}*|лир\\p{L}*|zł|zloty|zlotych|forint\\p{L}*|franc\\p{L}*|франк\\p{L}*|sfr\\.?|fr\\.|(?<=\\d\\s?)fr|fr(?=\\d)|kr|krone\\p{L}*|kron\\p{L}*|крон\\p{L}*|pound\\p{L}*|sterling|фунт\\p{L}*|yen|йен\\p{L}*|yuan|юан\\p{L}*|rupee\\p{L}*|рупи\\p{L}*|tenge|тенге|lei|лей|leu|сум|сом|dirham\\p{L}*|дирхам\\p{L}*|dinar\\p{L}*|динар\\p{L}*|riyal\\p{L}*|hryvn\\p{L}*|гривн\\p{L}*|lari|лари|драм|р|тр|tl|тл|美元|欧元|人民币|英镑|日元|円|元';
const WORD = `(?:${ISO_CODES}|${CURRENCY_NAMES})`;
/** `5k`, `5 mln`, `5 млн`, `5 тыс.`, `5 thousand`: a multiplier right after a number. */
const MULT =
  '(?:\\s?(?:(?:k|m|mn|mln|mio|к|тыс|млн|min|мың)\\.?|thousand|million|тысяч\\p{L}*|миллион\\p{L}*)(?![\\p{L}]))';
const NUMBER = '\\d[\\d\\s.,\u00a0\u202f]*\\d|\\d';
const PIECE = `(?:${NUMBER})(?:${MULT})?`;
const RANGE_TAIL = `(?:\\s?[-–—]\\s?(?:${PIECE}))?`;
const NOT_LETTER_BEFORE = '(?<![\\p{L}\\p{N}])';
const NOT_LETTER_AFTER = '(?![\\p{L}])';

/** `€10`, `$ 10`, `EUR 10`, `eur10`, `CHF500` (currency first) and `10 €`, `10 euro`, `5k EUR`, `3,943 EUR`, `100-200 azn` (amount first). */
const AMOUNT = new RegExp(
  `(?:(?:${SYMBOL}|${NOT_LETTER_BEFORE}${WORD}${NOT_LETTER_AFTER})\\s?(?:${PIECE})${RANGE_TAIL})|(?:(?:${PIECE})${RANGE_TAIL}\\s?(?:(?:us\\s?)?${SYMBOL}|${WORD}${NOT_LETTER_AFTER}))`,
  'giu',
);
const PIECE_IN = new RegExp(`(${NUMBER})(${MULT})?`, 'giu');

const NUMBER_WORD =
  '(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion|sıfır|iki|üç|dörd|beş|altı|yeddi|səkkiz|doqquz|iyirmi|otuz|qırx|əlli|altmış|yetmiş|səksən|doxsan|yüz|min|milyon|ноль|один|одна|одну|два|две|три|четыре|пять|шесть|семь|восемь|девять|десять|одиннадцать|двенадцать|тринадцать|четырнадцать|пятнадцать|шестнадцать|семнадцать|восемнадцать|девятнадцать|двадцать|тридцать|сорок|пятьдесят|шестьдесят|семьдесят|восемьдесят|девяносто|сто|двести|триста|четыреста|пятьсот|шестьсот|семьсот|восемьсот|девятьсот|тысяч\\p{L}*|тысяча|миллион\\p{L}*|тыс\\.?|млн\\.?)';
/** The ISO codes a spelled number may precede: `try` is left out ("one try" is not a lira amount). */
const SPELLED_ISO_CODES = ISO_CODES.replace('|try|', '|');
/** A number written in words next to a currency name: `five thousand euros`, `beş min avro`, `пять тысяч евро`. Its value is not computed: fail closed. */
const SPELLED_AMOUNT = new RegExp(
  `(?<![\\p{L}])${NUMBER_WORD}(?:[\\s-]+(?:${NUMBER_WORD}|and|və|и))*[\\s-]+(?:(?:${CURRENCY_NAMES}|${SPELLED_ISO_CODES})(?![\\p{L}])|${SYMBOL})`,
  'iu',
);

const MULTIPLIER_OF = (written: string | undefined): number => {
  if (written === undefined) return 0;
  const w = written.trim().toLowerCase().replace(/\.$/, '');
  if (/^(?:m|mn|mln|mio|млн|million|миллион)/u.test(w)) return 6;
  return 3;
};

/** `canonical * 10^places` on the decimal text (no floating point). */
function scaleByPowerOfTen(canonical: string, places: number): string {
  if (places === 0) return canonical;
  const [integer = '', fraction = ''] = canonical.split('.');
  const whole = (integer + fraction.slice(0, places).padEnd(places, '0')).replace(/^0+(?=\d)/, '');
  const rest = fraction.slice(places).replace(/0+$/, '');
  return rest === '' ? whole : `${whole}.${rest}`;
}

/**
 * The canonical decimal of a written number: spaces and no-break spaces are grouping; with both `.` and `,` the LAST one is the decimal mark;
 * a lone separator followed by exactly three digits (and a leading group of at most three) is a thousands mark, otherwise a decimal mark.
 * `3,943` -> `3943`, `3.943,50` -> `3943.5`, `10.50` -> `10.5`, `1 500` -> `1500`.
 */
export function canonicalAmount(written: string): string | undefined {
  const compact = written.replace(/[\s\u00a0\u202f]/g, '');
  if (!/^\d[\d.,]*$/.test(compact)) return undefined;
  const lastDot = compact.lastIndexOf('.');
  const lastComma = compact.lastIndexOf(',');
  let integer = compact;
  let fraction = '';
  if (lastDot >= 0 && lastComma >= 0) {
    const decimalAt = Math.max(lastDot, lastComma);
    integer = compact.slice(0, decimalAt);
    fraction = compact.slice(decimalAt + 1);
  } else if (lastDot >= 0 || lastComma >= 0) {
    const at = Math.max(lastDot, lastComma);
    const sep = compact[at] ?? '.';
    const groups = compact.split(sep);
    const isThousands =
      groups.length > 1 && groups.slice(1).every((g) => g.length === 3) && (groups[0]?.length ?? 4) <= 3;
    if (!isThousands) {
      integer = compact.slice(0, at);
      fraction = compact.slice(at + 1);
    }
  }
  const digits = integer.replace(/[.,]/g, '');
  if (digits === '' || !/^\d*$/.test(fraction)) return undefined;
  const whole = digits.replace(/^0+(?=\d)/, '');
  const frac = fraction.replace(/0+$/, '');
  return frac === '' ? whole : `${whole}.${frac}`;
}

/** The text with every currency amount blanked: the date detector never reads `10.10 EUR` as the tenth of October. */
export function withoutAmounts(normalized: string): string {
  return normalized.replace(AMOUNT, ' ');
}

/** The canonical value of one written piece (`3,943`, `5k`, `2.5 млн`): its number scaled by its multiplier, or `?written` when unreadable. */
function pieceValue(written: string, multiplier: string | undefined): string {
  const canonical = canonicalAmount(written);
  return canonical === undefined ? `?${written}` : scaleByPowerOfTen(canonical, MULTIPLIER_OF(multiplier));
}

/** Every amount (range ends included, multipliers applied) written next to a currency, canonical; a spelled-out amount is `?` (unreadable). */
export function currencyAmounts(normalized: string): string[] {
  const out: string[] = [];
  for (const m of normalized.matchAll(AMOUNT)) {
    for (const n of m[0].matchAll(PIECE_IN)) out.push(pieceValue(n[1] ?? '', n[2]));
  }
  out.push(...figuresNearCurrency(normalized));
  if (SPELLED_AMOUNT.test(normalized)) out.push('?spelled');
  return out;
}

/**
 * Words of a sentence that make a figure a MONEY figure even with no currency written: fee, tuition, cost, price, deposit, stipend, payment,
 * "per year" and their az / ru equivalents.
 */
const MONEY_LEXEME = new RegExp(
  '(?<![\\p{L}])(?:fees?|tuition|costs?|costing|prices?|priced|pricing|deposits?|stipends?|payments?|rent(?:s|ed|al)?|housing|accommodation|dorm(?:itory|itories|s)?|scholarships?|grants?|bursar(?:y|ies)|allowances?|per\\s+(?:year|annum|month|week|semester|term|credit)|a\\s+(?:year|month|week)|annually|yearly|monthly|weekly|kira\\p{L}*|yataqxana\\p{L}*|haqq\\p{L}*|ödəniş\\p{L}*|qiymət\\p{L}*|depozit\\p{L}*|illik|aylıq|təqaüd\\p{L}*|стоимост\\p{L}*|стоит|цен[аыуе]\\p{L}*|платеж\\p{L}*|оплат\\p{L}*|плата|платы|взнос\\p{L}*|депозит\\p{L}*|стипенд\\p{L}*|аренд\\p{L}*|жиль\\p{L}*|общежити\\p{L}*|грант\\p{L}*|в\\s+год|в\\s+месяц|в\\s+неделю|за\\s+год)',
  'giu',
);
/** A figure that is a score or a grade, not money. */
const SCORE_BEFORE =
  /(?:ielts|toefl|pte|duolingo|gpa|cgpa|band|score|level|grade|cefr|gre|gmat|sat|балл\p{L}*|оценк\p{L}*|bal|skor)\s*[:=]?\s*$/iu;
/** A figure followed by a unit that makes it a duration, a count or a share: `3 years`, `2 documents`, `30%`, `60 ECTS`. */
const UNIT_AFTER =
  /^\s?-?\s?(?:%|years?|yrs?|months?|weeks?|days?|hours?|semesters?|terms?|credits?|ects|points?|students?|places?|seats?|courses?|programm?es?|universit\p{L}*|documents?|steps?|times?|il\b|ildir|ay\b|həftə\p{L}*|gün\p{L}*|saat\p{L}*|semestr\p{L}*|kredit\p{L}*|bal\b|tələbə\p{L}*|yer\b|fənn\p{L}*|sənəd\p{L}*|год\p{L}*|лет\b|месяц\p{L}*|недел\p{L}*|дн\p{L}*|час\p{L}*|семестр\p{L}*|кредит\p{L}*|балл\p{L}*|студент\p{L}*|мест\p{L}*|документ\p{L}*|шаг\p{L}*|раз\b|курс\p{L}*)/iu;
const PER_YEAR_AFTER = /^\s?(?:per|a\s+year|each|every|annually|yearly|в\s+год)/iu;
const LEXEME_DISTANCE = 20;

/** A currency sign or a stand-alone currency word / code (`try` is an English word and does not count). */
const CURRENCY_TOKEN = new RegExp(`${SYMBOL}|${NOT_LETTER_BEFORE}(?:${WORD})${NOT_LETTER_AFTER}`, 'giu');
const NEAR_CURRENCY = 12;
const CLOCK_OR_NUMBER_SIGN_BEFORE = /(?:\d[:/]|#)$/u;
const CLOCK_AFTER = /^[:/]\d/u;

/** `text` with the given spans replaced by spaces of the same length, so every other index still points at the same character. */
function blanked(text: string, spans: ReadonlyArray<readonly [number, number]>): string {
  const chars = text.split('');
  for (const [from, to] of spans) for (let i = from; i < to && i < chars.length; i += 1) chars[i] = ' ';
  return chars.join('');
}

/**
 * A figure of three or more digits within `NEAR_CURRENCY` characters of a currency sign, code or name, with ANY punctuation between, is an
 * amount (`Amount: 5000 (EUR)`, `EUR - 5000`, `housing (EUR): 5000`). Figures already read as part of an amount, dates, calendar years, scores,
 * counts, durations and clock times are not.
 */
function figuresNearCurrency(normalized: string): string[] {
  const tokens = [...normalized.matchAll(CURRENCY_TOKEN)]
    .filter((m) => m[0] !== 'try')
    .map((m) => [m.index ?? 0, (m.index ?? 0) + m[0].length] as const);
  if (tokens.length === 0) return [];
  const spans = [
    ...[...normalized.matchAll(AMOUNT)].map((m) => [m.index ?? 0, (m.index ?? 0) + m[0].length] as const),
    ...writtenDates(normalized).map((d) => [d.start, d.end] as const),
  ];
  const text = blanked(normalized, spans);
  const out: string[] = [];
  for (const m of text.matchAll(PIECE_IN)) {
    const at = m.index ?? 0;
    const end = at + m[0].length;
    const value = pieceValue((m[1] ?? '').trim(), m[2]);
    if ((value.replace(/^\?/, '').split('.')[0]?.length ?? 0) < 3) continue;
    const after = text.slice(end, end + 24);
    if (CLOCK_OR_NUMBER_SIGN_BEFORE.test(text.slice(Math.max(0, at - 2), at)) || CLOCK_AFTER.test(after))
      continue;
    if (SCORE_BEFORE.test(text.slice(Math.max(0, at - 16), at)) || UNIT_AFTER.test(after)) continue;
    if (/^(?:19|20|21)\d{2}$/.test(value) && !PER_YEAR_AFTER.test(after)) continue;
    if (
      tokens.some(
        ([from, to]) =>
          (at >= to && at - to <= NEAR_CURRENCY) || (from >= end && from - end <= NEAR_CURRENCY),
      )
    )
      out.push(value);
  }
  return out;
}

/**
 * A figure with no currency next to it is still money when it sits in a sentence about fees, tuition, deposits or "per year": it must be an
 * entailed amount. Scores (IELTS 6.5), durations (3 years), counts (2 documents), shares (30%), clock times and calendar years are not figures.
 */
function bareMoneyNotEntailed(normalized: string, facts: ReadonlySet<string>): boolean {
  const text = withoutDates(withoutAmounts(normalized));
  for (const sentence of text.split(/(?<=[.!?])\s+/u)) {
    const lexemes = [...sentence.matchAll(MONEY_LEXEME)].map(
      (m) => [m.index ?? 0, (m.index ?? 0) + m[0].length] as const,
    );
    if (lexemes.length === 0) continue;
    for (const m of sentence.matchAll(PIECE_IN)) {
      const at = m.index ?? 0;
      const written = m[1] ?? '';
      const end = at + m[0].length;
      const before = sentence.slice(Math.max(0, at - 16), at);
      const after = sentence.slice(end, end + 24);
      if (/[:#/]$/u.test(before) || /^[:/]\d/u.test(after)) continue;
      if (SCORE_BEFORE.test(before) || UNIT_AFTER.test(after)) continue;
      const value = pieceValue(written.trim(), m[2]);
      if (!value.startsWith('?') && facts.has(value)) continue;
      const integerDigits = value.replace(/^\?/, '').split('.')[0]?.length ?? 0;
      if (/^(?:19|20|21)\d{2}$/.test(value) && !PER_YEAR_AFTER.test(after)) continue;
      const adjacent = lexemes.some(
        ([from, to]) => at - to <= LEXEME_DISTANCE && from - end <= LEXEME_DISTANCE,
      );
      if (integerDigits >= 3 || adjacent) return true;
    }
  }
  return false;
}

/**
 * INTAKE: any amount is a finding. COUNSELOR: an amount is a finding unless its canonical value is a numeric fact of the turn (a Slice Card
 * of the turn or the caller's order / credit / checklist facts); an amount the parser cannot read (and any amount spelled in words) is a
 * finding too, and so is a bare figure in a sentence about money (`7500 per year`).
 */
export function findMoneyFindings(
  normalized: string,
  facts: ReadonlySet<string>,
  entail: boolean,
): Finding[] {
  const amounts = currencyAmounts(normalized);
  if (!entail) return amounts.length === 0 ? [] : [{ kind: 'MONEY', code: 'AMOUNT_NOT_ALLOWED' }];
  const unproven = amounts.some((a) => a.startsWith('?') || !facts.has(a));
  return unproven || bareMoneyNotEntailed(normalized, facts)
    ? [{ kind: 'MONEY', code: 'AMOUNT_NOT_ENTAILED' }]
    : [];
}
