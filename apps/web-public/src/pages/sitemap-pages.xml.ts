import type { APIRoute } from 'astro';
import { UI_LOCALES } from '@prometheus/ui-tokens/locale';
import { IMPRINT_PENDING, LEGAL_DOCUMENTS_PENDING } from '../content/legal';
import { PAGES, type PageId } from '../routing';
import { urlset } from '../wiki/seo';

/**
 * `/sitemap-pages.xml` (prerendered): the indexable prerendered pages in every locale. A page that is `noindex` is never listed: the
 * legal documents while their text is pending (content/legal.ts), the imprint while it has placeholders, and the token landing views
 * (unsubscribe, mute) always.
 */
const indexable = (): PageId[] => [
  'home',
  ...(['terms', 'privacy', 'refundPolicy'] as const).filter(
    (d) => !(LEGAL_DOCUMENTS_PENDING as readonly string[]).includes(d),
  ),
  ...((IMPRINT_PENDING as readonly string[]).length === 0 ? (['imprint'] as const) : []),
];

export const GET: APIRoute = ({ site }) => {
  const origin = site ?? new URL('https://prometheusedu.eu');
  const entries = indexable().flatMap((page) => UI_LOCALES.map((locale) => ({ locale, path: PAGES[page] })));
  return new Response(urlset(entries, origin), {
    headers: { 'Content-Type': 'application/xml; charset=utf-8' },
  });
};
