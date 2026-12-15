import type { APIRoute } from 'astro';

/** `/robots.txt` (prerendered): everything public may be crawled except the API; the sitemap index lists the pages (T7 M-A2). */
export const GET: APIRoute = ({ site }) =>
  new Response(
    [
      'User-agent: *',
      'Allow: /',
      'Disallow: /api/',
      '',
      `Sitemap: ${new URL('/sitemap.xml', site ?? 'https://prometheusedu.eu').href}`,
      '',
    ].join('\n'),
    { headers: { 'Content-Type': 'text/plain; charset=utf-8' } },
  );
