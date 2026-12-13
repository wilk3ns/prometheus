import type { APIRoute } from 'astro';
import { cacheControlOf, minHint, NotFound, WikiUnavailable, type CacheHint } from '../../../wiki/api';
import { latestSeasons } from '../../../wiki/hub';
import { isLocale, urlset, WIKI_PATHS } from '../../../wiki/seo';
import { wikiApi } from '../../../wiki/server';

/**
 * `/{locale}/wiki/sitemap.xml` (T7 M-A2): every servable wiki URL of one locale, generated from the API AT REQUEST TIME (SSR, cached as
 * the API's own responses are). Not at build time: the catalogue changes whenever a spec turns ACTIVE or is QUARANTINED, and a build
 * must never depend on a running API or ship URLs that now 404. A sitemap only lists URLs under its own directory, so each locale has
 * its own; the root `/sitemap.xml` index names all three. Programme URLs need each university's detail (no public programme list
 * exists: CONTRACT_GAP), fetched with bounded concurrency through the same cache.
 */
export const prerender = false;

const CONCURRENCY = 6;

export const GET: APIRoute = async ({ params, site }) => {
  const locale = params['locale'];
  if (!isLocale(locale))
    return new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain' } });
  const api = wikiApi(site);
  try {
    const [[countries, a], [universities, b]] = await Promise.all([api.countries(), api.universities()]);
    let hint: CacheHint = minHint(a, b);
    const listed = latestSeasons(countries);
    const destinations = [...new Set(universities.map((u) => u.countryIso2))].filter((iso2) =>
      listed.has(iso2),
    );
    const programs: string[] = [];
    for (let i = 0; i < universities.length; i += CONCURRENCY) {
      const details = await Promise.all(
        universities.slice(i, i + CONCURRENCY).map((u) =>
          api.university(u.slug).catch((error: unknown) => {
            // a university quarantined between the list and its detail is simply not listed
            if (error instanceof NotFound) return undefined;
            throw error;
          }),
        ),
      );
      for (const detail of details) {
        if (detail === undefined) continue;
        programs.push(...detail[0].programs.map((p) => p.slug));
        hint = minHint(hint, detail[1]);
      }
    }
    const paths = [
      WIKI_PATHS.hub,
      ...destinations.sort().map(WIKI_PATHS.destination),
      ...universities.map((u) => WIKI_PATHS.university(u.slug)),
      ...[...new Set(programs)].sort().map(WIKI_PATHS.program),
    ];
    const origin = site ?? new URL('https://prometheusedu.eu');
    return new Response(
      urlset(
        paths.map((path) => ({ locale, path })),
        origin,
      ),
      {
        headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': cacheControlOf(hint) },
      },
    );
  } catch (error) {
    if (!(error instanceof WikiUnavailable)) throw error;
    console.error(`[wiki] sitemap: upstream unavailable: ${error.message}`);
    return new Response('Service unavailable', {
      status: 503,
      headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store', 'Retry-After': '60' },
    });
  }
};
