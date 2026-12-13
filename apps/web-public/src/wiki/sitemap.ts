import { minHint, type CacheHint, type WikiReader } from './api';
import { latestSeasons } from './hub';
import { WIKI_PATHS } from './seo';

/**
 * Every servable wiki path of the catalogue (T7 M-A2) and the cache hint of the responses it used. R1: three list reads, never a detail
 * fan-out: the countries, the universities and the programme index (`GET /api/v1/wiki/program-index`), all served from core's one
 * catalogue snapshot, so a quarantined node is absent from every list at once (R3b c2 NIT-E). A programme is listed only when its
 * university is listed too. Any upstream failure propagates (`WikiUnavailable`: the route answers 503).
 */
export async function sitemapPaths(api: WikiReader): Promise<{ paths: string[]; hint: CacheHint }> {
  const [[countries, a], [universities, b], [programs, c]] = await Promise.all([
    api.countries(),
    api.universities(),
    api.programIndex(),
  ]);
  const hint: CacheHint = minHint(minHint(a, b), c);
  const listed = latestSeasons(countries);
  const destinations = [...new Set(universities.map((u) => u.countryIso2))].filter((iso2) =>
    listed.has(iso2),
  );
  const universitySlugs = new Set(universities.map((u) => u.slug));
  const programSlugs = [
    ...new Set(programs.filter((p) => universitySlugs.has(p.universitySlug)).map((p) => p.slug)),
  ];
  return {
    paths: [
      WIKI_PATHS.hub,
      ...destinations.sort().map(WIKI_PATHS.destination),
      ...[...universitySlugs].map(WIKI_PATHS.university),
      ...programSlugs.sort().map(WIKI_PATHS.program),
    ],
    hint,
  };
}
