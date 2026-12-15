import type { APIRoute } from 'astro';
import { cacheControlOf, retryAfterOf, WikiUnavailable } from '../../../wiki/api';
import { isLocale, urlset } from '../../../wiki/seo';
import { wikiApi } from '../../../wiki/server';
import { sitemapPaths } from '../../../wiki/sitemap';

/**
 * `/{locale}/wiki/sitemap.xml` (T7 M-A2): every servable wiki URL of one locale, generated from the API AT REQUEST TIME (SSR, cached as
 * the API's own responses are). Not at build time: the catalogue changes whenever a spec turns ACTIVE or is QUARANTINED, and a build
 * must never depend on a running API or ship URLs that now 404. A sitemap only lists URLs under its own directory, so each locale has
 * its own; the root `/sitemap.xml` index names all three. Programme URLs need each university's detail (no public programme list
 * exists: CONTRACT_GAP), fetched with bounded concurrency through the same cache.
 */
export const prerender = false;

export const GET: APIRoute = async ({ params, site, request }) => {
  const locale = params['locale'];
  if (!isLocale(locale))
    return new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain' } });
  const api = wikiApi(request);
  try {
    const { paths, hint } = await sitemapPaths(api);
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
      headers: {
        'Content-Type': 'text/plain',
        'Cache-Control': 'no-store',
        'Retry-After': String(retryAfterOf(error)),
      },
    });
  }
};
