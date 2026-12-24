// T7 M-A2: the server-rendered SEO wiki (ADR-S-T7-03) in Chromium, through the apex edge headers (support/wiki-proxy.ts: the CSP of
// deploy/edge/matrix.mjs with the pinned hashes). The SSR reads the recorded wiki API (CI) or a real core (WIKI_E2E_API_ORIGIN). The
// guard (support/guard.ts) fails any console error, page error, CSP violation, off-origin request and any client storage.
//   - every page in az/ru/en x 390/768/1440: one h1, no horizontal overflow, exactly one Ember CTA and never two in a viewport, axe
//   - SSR CSP: every server-rendered response has no inline <script>/<style> outside the pinned hash list (the build gate never sees
//     these responses); JSON-LD is the one exempt data block, and the gate's own negative control still flags an inline script
//   - SEO: title, description, canonical, az/ru/en/x-default alternates, valid JSON-LD that matches what the page shows, sitemaps, robots
//   - 404: unknown, malformed and QUARANTINED nodes answer the same 404 document and headers; a key redirects to the canonical slug
//   - keyboard: skip link, then the first card's link opens its page
import type { Page } from '@playwright/test';
import { pinnedHashes, unpinnedInline } from '../../../../apps/web-public/csp/inline-hashes.mjs';
import { expect, test } from '../../support/guard.ts';
import { countPrimaryCtasPerViewport, overflowX } from '../../support/layout.ts';
import { PORT, url } from '../../support/ports.ts';

const LOCALES = ['az', 'ru', 'en'] as const;
const WIDTHS = [390, 768, 1440] as const;
const SITE = 'https://prometheusedu.eu';
/** The golden records (PoliMi MSc CSE, WUT BSc CS networks) and their pages. */
const ROUTES = [
  { id: 'hub', path: '/wiki/', ld: 'CollectionPage' },
  { id: 'destination', path: '/wiki/destinations/pl/', ld: 'CollectionPage' },
  { id: 'university', path: '/wiki/universities/politecnico-di-milano/', ld: 'CollegeOrUniversity' },
  { id: 'program', path: '/wiki/programs/polimi-msc-cse/', ld: 'EducationalOccupationalProgram' },
  { id: 'program-full', path: '/wiki/programs/wut-bsc-cs-networks/', ld: 'EducationalOccupationalProgram' },
] as const;
const SHOTS = process.env['WIKI_SCREENSHOTS'] === '1';
const at = (path: string): string => url(PORT.wikiPublic, path);

type LdNode = Record<string, unknown> & { '@type'?: string };
const graphOf = async (page: Page): Promise<LdNode[]> => {
  const blocks = await page.locator('script[type="application/ld+json"]').allTextContents();
  expect(blocks, 'one JSON-LD block').toHaveLength(1);
  const doc = JSON.parse(blocks[0] ?? '') as { '@context': string; '@graph': LdNode[] };
  expect(doc['@context']).toBe('https://schema.org');
  return doc['@graph'];
};

for (const locale of LOCALES) {
  for (const route of ROUTES) {
    test.describe(`${route.id} (${locale})`, () => {
      for (const width of WIDTHS) {
        test(`renders clean at ${String(width)} px`, async ({ page, axe }) => {
          await page.setViewportSize({ width, height: 900 });
          const response = await page.goto(at(`/${locale}${route.path}`));
          expect(response?.status()).toBe(200);
          expect(response?.headers()['cache-control']).toBe(
            'public, max-age=300, stale-while-revalidate=600',
          );
          await expect(page.locator('html')).toHaveAttribute('lang', locale);
          await expect(page.locator('h1')).toHaveCount(1);
          await page.evaluate(() => document.fonts.ready);
          expect(await overflowX(page), 'horizontal overflow').toBeLessThanOrEqual(0);
          const perViewport = await countPrimaryCtasPerViewport(page);
          expect(Math.max(...perViewport), `Ember CTAs per viewport ${JSON.stringify(perViewport)}`).toBe(1);
          // the page's one Ember action (the closed mobile drawer carries the chrome's own, as on every landing-chrome page)
          await expect(page.locator('main [data-cta="primary"]'), 'one Ember action per page').toHaveCount(1);
          const cta = new URL((await page.locator('main [data-cta="primary"]').getAttribute('href')) ?? '');
          expect(cta.pathname).toBe('/start');
          expect(cta.searchParams.get('lang')).toBe(locale);
          // every external citation opens safely: https, new tab, no opener, no referrer
          for (const link of await page.locator('a[target="_blank"]').all()) {
            expect(await link.getAttribute('href')).toMatch(/^https:\/\//);
            expect(await link.getAttribute('rel')).toBe('noopener noreferrer');
          }
          await axe(page);
          if (SHOTS)
            await page.screenshot({
              path: `test-results/wiki/${route.id}-${locale}-${String(width)}.png`,
              fullPage: true,
            });
        });
      }

      test('SSR CSP: no inline script or style outside the pinned hashes', async ({ request }) => {
        const response = await request.get(at(`/${locale}${route.path}`));
        expect(response.status()).toBe(200);
        expect(response.headers()['content-security-policy']).toContain("script-src 'self'");
        const html = await response.text();
        expect(unpinnedInline(html, pinnedHashes())).toEqual([]);
        // the one exempt block is data, and its JSON can never close the element
        const ld = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(
          (m) => m[1] ?? '',
        );
        expect(ld).toHaveLength(1);
        expect(ld[0]).not.toMatch(/[<>&]/);
        expect(() => JSON.parse(ld[0] ?? '') as unknown).not.toThrow();
      });

      test('head: title, description, canonical, hreflang, JSON-LD', async ({ page }) => {
        await page.goto(at(`/${locale}${route.path}`));
        await expect(page).toHaveTitle(/· Prometheus$/);
        await expect(page.locator('meta[name="description"]')).toHaveAttribute('content', /.{40,}/);
        await expect(page.locator('meta[name="robots"]')).toHaveCount(0);
        await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
          'href',
          `${SITE}/${locale}${route.path}`,
        );
        const alternates = await page
          .locator('link[rel="alternate"]')
          .evaluateAll((links) =>
            links.map((l) => `${l.getAttribute('hreflang') ?? ''} ${l.getAttribute('href') ?? ''}`),
          );
        expect(alternates).toEqual([
          `az ${SITE}/az${route.path}`,
          `ru ${SITE}/ru${route.path}`,
          `en ${SITE}/en${route.path}`,
          `x-default ${SITE}/az${route.path}`,
        ]);
        // the header's language links name the same wiki page in each locale
        for (const code of LOCALES)
          await expect(page.locator(`.header-nav a.lang-btn[hreflang="${code}"]`)).toHaveAttribute(
            'href',
            `/${code}${route.path}`,
          );

        const graph = await graphOf(page);
        const main = graph.find((n) => n['@type'] === route.ld);
        expect(main, `${route.ld} node`).toBeDefined();
        const crumbs = graph.find((n) => n['@type'] === 'BreadcrumbList') as
          { itemListElement: { position: number; name: string; item: string }[] } | undefined;
        expect(crumbs?.itemListElement.at(-1)?.item).toBe(`${SITE}/${locale}${route.path}`);
        expect(crumbs?.itemListElement.map((c) => c.position)).toEqual(
          crumbs?.itemListElement.map((_, i) => i + 1),
        );
        // the visible breadcrumb names the same pages
        expect(await page.locator('.wiki-crumbs a').allTextContents()).toEqual(
          crumbs?.itemListElement.map((c) => c.name),
        );
        if (route.ld === 'EducationalOccupationalProgram') {
          const program = main as {
            name: string;
            url: string;
            offers?: { price: number; priceCurrency: string };
          };
          await expect(page.locator('h1')).toHaveText(program.name);
          expect(program.url).toBe(`${SITE}/${locale}${route.path}`);
          // the structured tuition is the number the page shows (no fabricated data either way)
          const shown =
            (await page.locator('.wiki-slab').first().locator('.wiki-slab-value').textContent()) ?? '';
          expect(shown.replace(/\D/g, '')).toBe(String(program.offers?.price));
          expect(program.offers?.priceCurrency).toBe('EUR');
        }
        if (route.ld === 'CollegeOrUniversity') {
          const university = main as { name: string; sameAs: string; address: { addressCountry: string } };
          await expect(page.locator('h1')).toHaveText(university.name);
          expect(university.sameAs).toMatch(/^https:\/\/[a-z0-9.-]+\/$/);
          expect(university.address.addressCountry).toMatch(/^[A-Z]{2}$/);
        }
      });
    });
  }
}

test.describe('every fact is cited', () => {
  test('each fact slab carries the official source pill of its field', async ({ page }) => {
    await page.goto(at('/en/wiki/programs/polimi-msc-cse/'));
    const tuition = page.locator('.wiki-slab', { hasText: 'Tuition' });
    await expect(tuition.locator('.wiki-source')).toHaveAttribute('href', /^https:\/\/www\.polimi\.it\//);
    const sources = page.locator('.wiki-source-row');
    await expect(sources.first()).toBeVisible();
    for (const row of await sources.all())
      await expect(row.locator('.wiki-source-date')).toHaveText(/^retrieved \d{1,2} \w{3} \d{4}$/);
  });

  test('a field the API does not send is not rendered', async ({ page }) => {
    // the PoliMi spec has no documents deadline, no classes start date and no entrance exam (null / [] in the API)
    await page.goto(at('/en/wiki/programs/polimi-msc-cse/'));
    await expect(page.locator('.wiki-slab dt')).toHaveText([
      'Tuition',
      'Application deadline',
      'University application fee',
    ]);
    await expect(page.getByRole('heading', { name: 'Entrance requirements' })).toHaveCount(0);
    // and the WUT spec has them, but no portal fee
    await page.goto(at('/en/wiki/programs/wut-bsc-cs-networks/'));
    await expect(page.locator('.wiki-slab dt')).toHaveText([
      'Tuition',
      'Application deadline',
      'Documents deadline',
      'Classes start',
    ]);
  });
});

test.describe('404 and redirects', () => {
  const NOT_FOUND = [
    { why: 'unknown programme', path: '/wiki/programs/wut-bsc-no-such-programme/' },
    { why: 'QUARANTINED programme', path: '/wiki/programs/wut-bsc-power-eng/' },
    { why: 'malformed slug', path: '/wiki/programs/a%20b/' },
    { why: 'unknown university', path: '/wiki/universities/no-such-university/' },
    { why: 'unknown destination', path: '/wiki/destinations/xx/' },
    { why: 'destination without a servable rule', path: '/wiki/destinations/de/' },
  ] as const;

  for (const { why, path } of NOT_FOUND)
    test(`${why}: the uniform 404 page`, async ({ page, axe, expectHttpError }) => {
      expectHttpError(404, new RegExp(`${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`));
      const response = await page.goto(at(`/en${path}`));
      expect(response?.status()).toBe(404);
      expect(response?.headers()['cache-control']).toBe('public, max-age=60');
      await expect(page.locator('[data-wiki-state="notFound"]')).toBeVisible();
      await expect(page.locator('meta[name="robots"][content="noindex"]')).toHaveCount(1);
      await expect(page.locator('link[rel="canonical"]')).toHaveCount(0);
      await expect(page.locator('script[type="application/ld+json"]')).toHaveCount(0);
      await axe(page);
    });

  test('a quarantined node is indistinguishable from an unknown one', async ({ request }) => {
    const body = async (slug: string) => {
      const response = await request.get(at(`/en/wiki/programs/${slug}/`));
      return {
        status: response.status(),
        cacheControl: response.headers()['cache-control'],
        // the language links name the requested path; everything else must be byte-identical
        html: (await response.text()).replaceAll(slug, '<slug>'),
      };
    };
    expect(await body('wut-bsc-power-eng')).toEqual(await body('wut-bsc-qqqq-qqq'));
  });

  test('a node requested by key redirects to its canonical slug', async ({ request }) => {
    for (const [from, to] of [
      ['/en/wiki/universities/polimi/', '/en/wiki/universities/politecnico-di-milano/'],
      ['/ru/wiki/programs/polimi:msc-cse/', '/ru/wiki/programs/polimi-msc-cse/'],
    ] as const) {
      const response = await request.get(at(from), { maxRedirects: 0 });
      expect(response.status()).toBe(301);
      expect(response.headers()['location']).toBe(to);
    }
  });
});

test.describe('sitemaps and robots', () => {
  test('each locale has a wiki sitemap of every servable URL with its alternates', async ({ request }) => {
    for (const locale of LOCALES) {
      const response = await request.get(at(`/${locale}/wiki/sitemap.xml`));
      expect(response.status()).toBe(200);
      expect(response.headers()['content-type']).toContain('application/xml');
      const xml = await response.text();
      const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
      for (const route of ROUTES) expect(locs).toContain(`${SITE}/${locale}${route.path}`);
      expect(locs.every((loc) => loc?.startsWith(`${SITE}/${locale}/wiki/`))).toBe(true);
      expect(xml, 'a quarantined programme is never listed').not.toContain('wut-bsc-power-eng');
      expect(xml.match(/hreflang="x-default"/g)).toHaveLength(locs.length);
    }
  });

  test('the root sitemap index names the pages sitemap and the three wiki sitemaps; robots points at it', async ({
    request,
  }) => {
    const index = await (await request.get(at('/sitemap.xml'))).text();
    expect([...index.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1])).toEqual([
      `${SITE}/sitemap-pages.xml`,
      `${SITE}/az/wiki/sitemap.xml`,
      `${SITE}/ru/wiki/sitemap.xml`,
      `${SITE}/en/wiki/sitemap.xml`,
    ]);
    const pages = await (await request.get(at('/sitemap-pages.xml'))).text();
    // only indexable prerendered pages: the landing and the approved legal pages (the imprint stays noindex while its data is pending)
    expect([...pages.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1])).toEqual(
      ['', 'terms/', 'privacy/', 'refund-policy/'].flatMap((page) =>
        ['az', 'ru', 'en'].map((locale) => `${SITE}/${locale}/${page}`),
      ),
    );
    const robots = await (await request.get(at('/robots.txt'))).text();
    expect(robots).toContain(`Sitemap: ${SITE}/sitemap.xml`);
    expect(robots).toContain('Disallow: /api/');
  });
});

test.describe('keyboard', () => {
  test('skip link, then the first university card opens its page', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(at('/en/wiki/'));
    await page.keyboard.press('Tab');
    await expect(page.locator('.skip-link')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('#main')).toBeFocused();
    const first = page.locator('.wiki-card-link').first();
    // tab forward from <main> until the first card link holds focus (breadcrumb, then the destination chips, then the cards)
    for (let i = 0; i < 20 && !(await first.evaluate((el) => el === document.activeElement)); i++)
      await page.keyboard.press('Tab');
    await expect(first).toBeFocused();
    const target = await first.getAttribute('href');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(at(target ?? ''));
    await expect(page.locator('h1')).toHaveCount(1);
  });
});

test.describe('CSP gate negative control', () => {
  test('an inline script outside the pin list is flagged; only the JSON-LD data block is exempt', () => {
    const pinned = pinnedHashes();
    expect(unpinnedInline('<script>alert(1)</script>', pinned)).toHaveLength(1);
    expect(unpinnedInline('<script type="module">x()</script>', pinned)).toHaveLength(1);
    expect(unpinnedInline('<script type="application/json">{}</script>', pinned)).toHaveLength(1);
    expect(unpinnedInline('<style>a{}</style>', pinned)).toHaveLength(1);
    expect(unpinnedInline('<script type="application/ld+json">{}</script>', pinned)).toEqual([]);
  });
});
