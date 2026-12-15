import type { APIRoute } from 'astro';
import { UI_LOCALES } from '@prometheus/ui-tokens/locale';
import { sitemapIndex } from '../wiki/seo';

/**
 * `/sitemap.xml` (prerendered): the sitemap index of the public site. It names the prerendered pages' sitemap and the three SSR wiki
 * sitemaps (`/{locale}/wiki/sitemap.xml`, generated from the API on request: src/pages/[locale]/wiki/sitemap.xml.ts).
 */
export const GET: APIRoute = ({ site }) => {
  const origin = site ?? new URL('https://prometheusedu.eu');
  return new Response(
    sitemapIndex([
      new URL('/sitemap-pages.xml', origin).href,
      ...UI_LOCALES.map((locale) => new URL(`/${locale}/wiki/sitemap.xml`, origin).href),
    ]),
    { headers: { 'Content-Type': 'application/xml; charset=utf-8' } },
  );
};
