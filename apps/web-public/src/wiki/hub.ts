import type { UiLocale } from '@prometheus/ui-tokens/primitives';
import { minHint, type CacheHint, type WikiReader } from './api';
import { seasonOrder, type CountrySummary, type UniversitySummary } from './decode';
import { countryName } from './format';

/** One destination of a university list: its servable universities, newest-season country facts when the API has them. */
export interface CountryGroup {
  readonly iso2: string;
  readonly name: string;
  /** The country's newest season row (`GET /wiki/countries`), absent when the API lists no servable rule for it. */
  readonly country: CountrySummary | undefined;
  readonly universities: readonly UniversitySummary[];
}

/** The newest season of each country (the API sends one row per country and season). */
export function latestSeasons(countries: readonly CountrySummary[]): Map<string, CountrySummary> {
  const out = new Map<string, CountrySummary>();
  for (const c of countries) {
    const seen = out.get(c.iso2);
    if (seen === undefined || seasonOrder(c.season) > seasonOrder(seen.season)) out.set(c.iso2, c);
  }
  return out;
}

/** Universities grouped by destination, destinations in the reader's alphabetical order, universities by English name. */
export function groupByCountry(
  locale: UiLocale,
  countries: readonly CountrySummary[],
  universities: readonly UniversitySummary[],
): CountryGroup[] {
  const latest = latestSeasons(countries);
  const groups = new Map<string, UniversitySummary[]>();
  for (const u of universities) groups.set(u.countryIso2, [...(groups.get(u.countryIso2) ?? []), u]);
  const collator = new Intl.Collator(locale);
  return [...groups]
    .map(([iso2, list]) => ({
      iso2,
      name: countryName(locale, iso2),
      country: latest.get(iso2),
      universities: [...list].sort((a, b) => collator.compare(a.nameEn, b.nameEn)),
    }))
    .sort((a, b) => collator.compare(a.name, b.name));
}

export async function hubData(
  api: WikiReader,
): Promise<readonly [{ countries: CountrySummary[]; universities: UniversitySummary[] }, CacheHint]> {
  const [[countries, a], [universities, b]] = await Promise.all([api.countries(), api.universities()]);
  return [{ countries, universities }, minHint(a, b)];
}
