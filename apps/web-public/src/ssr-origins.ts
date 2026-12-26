import { originsFromSite, substituteSitePlaceholders, type BrowserOrigins } from '@prometheus/runtime-config';

type Env = Readonly<Record<string, string | undefined>>;

/**
 * ADR-S-T8-04: pages are written with the placeholder origin (astro.config.mjs `site`, src/config.ts). The edge substitutes it in every
 * prerendered file; a server-rendered page (the SEO wiki) never passes through that step, so the SSR process substitutes it here, from
 * `PUBLIC_SITE_ORIGIN` read at RUNTIME (the apex origin; `app.`/`pay.`/`ops.` follow the 4-origin layout). There is no default: without a
 * valid value a page would name `site.invalid` in its canonical, hreflang and CTAs, so every server-rendered text answers 503 instead
 * (a crawler retries a 503; it would index the placeholder).
 */
export function ssrOriginsFromEnv(env: Env | undefined): BrowserOrigins | null {
  try {
    return originsFromSite(env?.['PUBLIC_SITE_ORIGIN'] ?? '');
  } catch {
    return null;
  }
}

/** Rewrites one server-rendered text response; any other response passes through untouched. */
export async function substituteResponse(
  response: Response,
  origins: BrowserOrigins | null,
  log: (line: string) => void,
): Promise<Response> {
  const type = response.headers.get('content-type') ?? '';
  if (!/^(?:text\/|application\/(?:[a-z+.-]*\+)?xml)/i.test(type)) return response;
  if (origins === null) {
    log('[ssr] PUBLIC_SITE_ORIGIN is missing or not a bare origin: every server-rendered page answers 503');
    return new Response('503 Service Unavailable', {
      status: 503,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'Retry-After': '60',
      },
    });
  }
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  return new Response(substituteSitePlaceholders(await response.text(), origins), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
