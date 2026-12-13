import { minHint, NotFound, type CacheHint, type WikiApi } from './api';
import { latestSeasons } from './hub';
import { WIKI_PATHS } from './seo';

const CONCURRENCY = 6;

/**
 * Every servable wiki path of the catalogue (T7 M-A2) and the cache hint of the responses it used. Programme URLs need each university's
 * detail (no public programme list exists: CONTRACT_GAP), fetched with bounded concurrency through the API's cache. R3b c2 NIT-E: a
 * university is listed only when its detail still answers; one quarantined between the list and its detail 404s and is dropped, its
 * programmes with it. Any other upstream failure propagates (`WikiUnavailable`: the route answers 503).
 */
export async function sitemapPaths(api: WikiApi): Promise<{ paths: string[]; hint: CacheHint }> {
  const [[countries, a], [universities, b]] = await Promise.all([api.countries(), api.universities()]);
  let hint: CacheHint = minHint(a, b);
  const listed = latestSeasons(countries);
  const destinations = [...new Set(universities.map((u) => u.countryIso2))].filter((iso2) =>
    listed.has(iso2),
  );
  const programs: string[] = [];
  const servable: string[] = [];
  for (let i = 0; i < universities.length; i += CONCURRENCY) {
    const batch = universities.slice(i, i + CONCURRENCY);
    const details = await Promise.all(
      batch.map((u) =>
        api.university(u.slug).catch((error: unknown) => {
          if (error instanceof NotFound) return undefined;
          throw error;
        }),
      ),
    );
    details.forEach((detail, at) => {
      const university = batch[at];
      if (detail === undefined || university === undefined) return;
      servable.push(university.slug);
      programs.push(...detail[0].programs.map((p) => p.slug));
      hint = minHint(hint, detail[1]);
    });
  }
  return {
    paths: [
      WIKI_PATHS.hub,
      ...destinations.sort().map(WIKI_PATHS.destination),
      ...servable.map(WIKI_PATHS.university),
      ...[...new Set(programs)].sort().map(WIKI_PATHS.program),
    ],
    hint,
  };
}
