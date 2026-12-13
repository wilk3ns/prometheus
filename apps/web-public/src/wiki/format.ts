import type { UiLocale } from '@prometheus/ui-tokens/primitives';
import type { WikiText } from './copy';
import type { Citation } from './decode';

/**
 * Presentation of API facts (T7 M-A2). Names of countries and languages come from the ISO codes through `Intl.DisplayNames` (CLDR), so
 * nothing is translated by hand; money, dates and instants through `Intl`. Nothing here produces a fact the API did not send.
 */
/**
 * The CLDR locale numbers and dates are formatted in: `en` pages read British conventions (`25 Feb 2027`, 24-hour clock), the audience's
 * European reading, not the US default of plain `en`. Names (`Intl.DisplayNames`) use the page locale itself.
 */
const fmt = (locale: UiLocale): string => (locale === 'en' ? 'en-GB' : locale);

export const countryName = (locale: UiLocale, iso2: string): string =>
  new Intl.DisplayNames([locale], { type: 'region', fallback: 'code' }).of(iso2) ?? iso2;

export const languageName = (locale: UiLocale, code: string): string =>
  new Intl.DisplayNames([locale], { type: 'language', fallback: 'code' }).of(code) ?? code;

/** Whole euros (`3943` -> `€3,943` / `3 943 €`). */
export const eur = (locale: UiLocale, amount: number): string =>
  new Intl.NumberFormat(fmt(locale), {
    style: 'currency',
    currency: 'EUR',
    maximumFractionDigits: Number.isInteger(amount) ? 0 : 2,
  }).format(amount);

export const eurCents = (locale: UiLocale, cents: number): string => eur(locale, cents / 100);

export const number = (locale: UiLocale, n: number): string => new Intl.NumberFormat(fmt(locale)).format(n);

/** A calendar day (`YYYY-MM-DD`, or the UTC day of an instant), as `25 Feb 2027`. */
export const date = (locale: UiLocale, value: string): string =>
  new Intl.DateTimeFormat(fmt(locale), { dateStyle: 'medium', timeZone: 'UTC' }).format(
    new Date(value.length === 10 ? `${value}T00:00:00Z` : value),
  );

/**
 * The time zone a destination's deadlines are announced in. Every `DestinationCountry` of the contract (IT, DE, PL, HU, TR) has exactly
 * one; any other country shows UTC. The zone is always printed, so an instant is never ambiguous.
 */
const ZONES: Readonly<Record<string, string>> = {
  IT: 'Europe/Rome',
  DE: 'Europe/Berlin',
  PL: 'Europe/Warsaw',
  HU: 'Europe/Budapest',
  TR: 'Europe/Istanbul',
};

export interface Deadline {
  readonly date: string;
  readonly time: string;
}

/** An application instant in the destination's zone: `{ date: '25 Feb 2027', time: '23:59 CET' }`. */
export function deadline(locale: UiLocale, instant: string, countryIso2: string): Deadline {
  const timeZone = ZONES[countryIso2] ?? 'UTC';
  const at = new Date(instant);
  return {
    date: new Intl.DateTimeFormat(fmt(locale), { dateStyle: 'medium', timeZone }).format(at),
    time: new Intl.DateTimeFormat(fmt(locale), {
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      timeZone,
      timeZoneName: 'short',
    }).format(at),
  };
}

/** `2027-FALL` -> `Fall 2027` / `Payız 2027` / `Осень 2027`. */
export const seasonLabel = (t: WikiText, season: string): string =>
  `${season.endsWith('SPRING') ? t.season.SPRING : t.season.FALL} ${season.slice(0, 4)}`;

/** A code without a label (`DSU_LOMBARDIA`): its words, short ones kept as acronyms (`DSU Lombardia`). */
export const humanize = (code: string): string =>
  code
    .split('_')
    .filter((w) => w !== '')
    .map((w) => (w.length <= 3 ? w : `${w.charAt(0)}${w.slice(1).toLowerCase()}`))
    .join(' ');

export const labelOf = (labels: Readonly<Record<string, string>>, code: string): string =>
  labels[code] ?? humanize(code);

/** Which fact a citation backs, from its `field_path` (the `wiki.*` column it addresses, ENG-T2). */
export type CitedFact =
  'tuition' | 'window' | 'english' | 'docs' | 'fee' | 'classes' | 'entrance' | 'scholarships' | 'other';

export function citedFact(fieldPath: string): CitedFact {
  const column = fieldPath.split('.')[0] ?? '';
  if (column === 'tuition_annual_eur') return 'tuition';
  if (column === 'app_window_open_at' || column === 'app_window_close_at') return 'window';
  if (column.startsWith('min_english_requirements')) return 'english';
  if (column === 'qualified_docs_deadline_at') return 'docs';
  if (column === 'official_portal_fee_eur_cents') return 'fee';
  if (column === 'classes_start_date') return 'classes';
  if (column.startsWith('required_entrance_exams')) return 'entrance';
  if (column.startsWith('scholarship_waiver_codes')) return 'scholarships';
  return 'other';
}

/** The distinct source URLs that back one fact (several field paths may cite one page). */
export const sourcesFor = (citations: readonly Citation[], fact: CitedFact): Citation[] => {
  const seen = new Set<string>();
  return citations.filter((c) => {
    if (citedFact(c.fieldPath) !== fact || seen.has(c.url)) return false;
    seen.add(c.url);
    return true;
  });
};

/** One row per distinct source URL, with the labels of what it backs and its latest retrieval. */
export interface SourceRow {
  readonly url: string;
  readonly host: string;
  readonly labels: readonly string[];
  readonly retrievedAt: string;
}

export function sourceRows(
  groups: readonly { readonly label: (c: Citation) => string; readonly citations: readonly Citation[] }[],
): SourceRow[] {
  const rows = new Map<string, { host: string; labels: Set<string>; retrievedAt: string }>();
  for (const group of groups)
    for (const c of group.citations) {
      const row = rows.get(c.url) ?? { host: c.host, labels: new Set<string>(), retrievedAt: c.retrievedAt };
      row.labels.add(group.label(c));
      if (c.retrievedAt > row.retrievedAt) row.retrievedAt = c.retrievedAt;
      rows.set(c.url, row);
    }
  return [...rows].map(([url, r]) => ({
    url,
    host: r.host,
    labels: [...r.labels],
    retrievedAt: r.retrievedAt,
  }));
}

/** The page of a source URL as a reader reads it (`/en/the-politecnico/our-figures`); a malformed escape stays as sent. */
export function sourcePath(url: string): string {
  const path = new URL(url).pathname;
  try {
    return decodeURI(path);
  } catch {
    return path;
  }
}
