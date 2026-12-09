import type { Finding } from './types.js';

/** Currency symbols and codes (az / ru / en); words are matched on letter boundaries, symbols anywhere. */
const SYMBOL = '[€$£₼₺]';
const WORD =
  '(?:eur|euro|euros|usd|azn|try|pln|huf|gbp|rub|lira|zł|zloty|zlotych|forint|avro|manat|манат|евро|долл\\w*|руб\\w*|dollar\\w*|dolar\\w*)';
const NUMBER = '\\d[\\d\\s.,\u00a0\u202f]*\\d|\\d';
const RANGE_TAIL = `(?:\\s?[-–—]\\s?(?:${NUMBER}))?`;
const NOT_LETTER_BEFORE = '(?<![\\p{L}\\p{N}])';
const NOT_LETTER_AFTER = '(?![\\p{L}])';

/** `€10`, `$ 10`, `EUR 10`, `eur10` (currency first) and `10 €`, `10 euro`, `3,943 EUR`, `100-200 azn` (amount first). */
const AMOUNT = new RegExp(
  `(?:(?:${SYMBOL}|${NOT_LETTER_BEFORE}${WORD})\\s?(${NUMBER})${RANGE_TAIL})|(?:(${NUMBER})${RANGE_TAIL}\\s?(?:${SYMBOL}|${WORD}${NOT_LETTER_AFTER}))`,
  'giu',
);
const NUMBER_IN = new RegExp(NUMBER, 'gu');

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

/** Every amount (range ends included) written next to a currency, canonical. */
export function currencyAmounts(normalized: string): string[] {
  const out: string[] = [];
  for (const m of normalized.matchAll(AMOUNT)) {
    for (const n of m[0].matchAll(NUMBER_IN)) {
      const canonical = canonicalAmount(n[0]);
      out.push(canonical ?? `?${n[0]}`);
    }
  }
  return out;
}

/**
 * INTAKE: any amount is a finding. COUNSELOR: an amount is a finding unless its canonical value is a numeric fact of the turn (a Slice Card
 * of the turn or the caller's order / credit / checklist facts); an amount the parser cannot read is a finding too.
 */
export function findMoneyFindings(
  normalized: string,
  facts: ReadonlySet<string>,
  entail: boolean,
): Finding[] {
  const amounts = currencyAmounts(normalized);
  if (amounts.length === 0) return [];
  if (!entail) return [{ kind: 'MONEY', code: 'AMOUNT_NOT_ALLOWED' }];
  return amounts.some((a) => a.startsWith('?') || !facts.has(a))
    ? [{ kind: 'MONEY', code: 'AMOUNT_NOT_ENTAILED' }]
    : [];
}
