/**
 * Q2 value-entailment (ENG-T3 §0.2), pure: on AI-curated rows a cited NUMBER or ISO DATE must literally appear in
 * its backing verbatim quote, so a model can never attach a real quote to a different value.
 *  - numbers: digit groups are normalised (spaces / NBSP / thin spaces / commas / dots / apostrophes as thousands
 *    separators, currency symbols ignored), e.g. 5520 matches "€ 5 520", "5,520" or "5.520"; decimals match with a
 *    `.` or `,` separator ("6.5" / "6,5");
 *  - dates (`YYYY-MM-DD...`): the year must appear AND either the month name (en/it/pl/de/hu/tr, any case) or a
 *    numeric day + month pair (15.07, 15/07, 07-15, 15 07);
 * Booleans and enums are NOT checked here (EG-004 quote presence + Agent B semantic entailment govern them), so
 * negated prose such as "Payment by credit card is currently unavailable" -> false is never false-quarantined.
 */

const SEP = "[    ,.'’]";
const NUMBER_TOKEN = new RegExp(`\\d+(?:${SEP}\\d+)*`, 'g');

/** Every numeric value a quote can be read as. */
export function numbersInQuote(quote: string): number[] {
  const out = new Set<number>();
  for (const m of quote.matchAll(NUMBER_TOKEN)) {
    const token = m[0];
    const groups = token.split(new RegExp(SEP));
    const seps = token.match(new RegExp(SEP, 'g')) ?? [];
    if (groups.length === 1) {
      out.add(Number(token));
      continue;
    }
    const [first, ...rest] = groups;
    let interpreted = false;
    // thousands grouping: 1-3 leading digits, then groups of exactly 3
    if (first !== undefined && first.length <= 3 && rest.every((g) => g.length === 3)) {
      out.add(Number(groups.join('')));
      interpreted = true;
    }
    // a final ',' / '.' group is a decimal part ("6,5", "5,520.50", "1 234,5")
    const last = seps.at(-1);
    if (last === ',' || last === '.') {
      const intGroups = groups.slice(0, -1);
      const [i0, ...irest] = intGroups;
      if (
        i0 !== undefined &&
        (intGroups.length === 1 || (i0.length <= 3 && irest.every((g) => g.length === 3)))
      ) {
        out.add(Number(`${intGroups.join('')}.${groups.at(-1) ?? '0'}`));
        interpreted = true;
      }
    }
    // otherwise these are unrelated numbers that merely sit next to each other ("2026 2027")
    if (!interpreted) for (const g of groups) out.add(Number(g));
  }
  return [...out].filter((n) => Number.isFinite(n));
}

export function numberEntailed(value: number, quote: string): boolean {
  return numbersInQuote(quote).some((n) => Math.abs(n - value) < 1e-9);
}

const MONTHS: readonly (readonly string[])[] = [
  ['jan', 'gennaio', 'stycz', 'januar', 'január', 'ocak'],
  ['feb', 'febbraio', 'lut', 'februar', 'február', 'şubat', 'subat'],
  ['mar', 'marzo', 'marc', 'märz', 'március', 'mart'],
  ['apr', 'aprile', 'kwie', 'április', 'nisan'],
  ['may', 'maggio', 'maj', 'mai', 'május', 'mayıs', 'mayis'],
  ['jun', 'giugno', 'czerw', 'juni', 'június', 'haziran'],
  ['jul', 'luglio', 'lip', 'juli', 'július', 'temmuz'],
  ['aug', 'agosto', 'sierp', 'august', 'augusztus', 'ağustos', 'agustos'],
  ['sep', 'settembre', 'wrze', 'szeptember', 'eylül', 'eylul'],
  ['oct', 'ottobre', 'paźdz', 'pazdz', 'okt', 'október', 'ekim'],
  ['nov', 'novembre', 'listop', 'november', 'kasım', 'kasim'],
  ['dec', 'dicembre', 'grud', 'dezember', 'december', 'aralık', 'aralik'],
];

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})/;

export function dateEntailed(iso: string, quote: string): boolean {
  const m = ISO_DATE.exec(iso);
  if (m === null) return true; // not a calendar value
  const [, year, month, day] = m;
  if (year === undefined || month === undefined || day === undefined) return false;
  if (!new RegExp(`(^|\\D)${year}(\\D|$)`).test(quote)) return false;
  const q = quote.toLowerCase();
  const names = MONTHS[Number(month) - 1] ?? [];
  if (names.some((n) => q.includes(n))) return true;
  const d = String(Number(day));
  const mo = String(Number(month));
  const dd = `0?${d}`;
  const mm = `0?${mo}`;
  return new RegExp(`(^|\\D)(${dd}[./\\- ]${mm}|${mm}[./\\-]${dd})(\\D|$)`).test(quote);
}

export type EntailmentVerdict = 'ENTAILED' | 'NOT_ENTAILED' | 'NOT_CHECKED';

function scalarEntailment(value: unknown, quote: string): EntailmentVerdict {
  if (typeof value === 'number') return numberEntailed(value, quote) ? 'ENTAILED' : 'NOT_ENTAILED';
  if (typeof value === 'string' && ISO_DATE.test(value))
    return dateEntailed(value, quote) ? 'ENTAILED' : 'NOT_ENTAILED';
  return 'NOT_CHECKED';
}

/**
 * T3 review MEDIUM-5: a citation on a JSON field (`min_english_requirements_json`, `rules_payload_json`, ...) backs
 * EVERY numeric and ISO-date leaf under it, so each leaf must be entailed by the quote; booleans, enums and free
 * text inside stay unchecked (Agent B semantic entailment).
 */
export function valueEntailment(value: unknown, quote: string): EntailmentVerdict {
  if (Array.isArray(value) || (typeof value === 'object' && value !== null)) {
    let checked = false;
    for (const child of Object.values(value as Record<string, unknown>)) {
      const verdict = valueEntailment(child, quote);
      if (verdict === 'NOT_ENTAILED') return 'NOT_ENTAILED';
      if (verdict === 'ENTAILED') checked = true;
    }
    return checked ? 'ENTAILED' : 'NOT_CHECKED';
  }
  return scalarEntailment(value, quote);
}
