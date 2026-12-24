// M-A1 (ENG-T7 M-A item 1): every web-public route in az/ru/en at 390/768/1440 on the production build (dist/client) under the public
// CSP (`script-src 'self'` + pinned Astro hashes, `style-src 'self'`). The guard (support/guard.ts) fails any console error, page error,
// CSP violation, off-origin request or navigation, and any client storage (zero-storage, no banner: comm U-1). Each run checks axe
// WCAG 2.1 A/AA, no horizontal overflow, at most one Ember CTA per viewport, the script switch, hreflang/canonical and the verbatim footer.
import { copyString } from '@prometheus/copy/strings';
import { expect, test } from '../../support/guard.ts';
import { PORT, url } from '../../support/ports.ts';
import { countPrimaryCtasPerViewport, overflowX } from '../../support/layout.ts';

const LOCALES = ['az', 'ru', 'en'] as const;
const WIDTHS = [390, 768, 1440] as const;
const ROUTES = [
  { id: 'home', path: '/' },
  { id: 'terms', path: '/terms/' },
  { id: 'privacy', path: '/privacy/' },
  { id: 'refund-policy', path: '/refund-policy/' },
  { id: 'imprint', path: '/legal/imprint/' },
  { id: 'unsubscribe', path: '/unsubscribe/' },
  { id: 'mute', path: '/reminders/mute/' },
] as const;
const SHOTS = process.env['WEB_PUBLIC_SCREENSHOTS'] === '1';
// a well-formed (but unsigned) token: the view shows its action; the API is never called in these runs
const TOKEN_SHAPED = 'eyJhIjoiMSJ9.c2ln';

for (const locale of LOCALES) {
  for (const route of ROUTES) {
    test.describe(`${route.id} (${locale})`, () => {
      for (const width of WIDTHS) {
        test(`renders clean at ${String(width)} px`, async ({ page, axe }) => {
          await page.setViewportSize({ width, height: 900 });
          const fragment =
            route.id === 'unsubscribe'
              ? `#u=${TOKEN_SHAPED}`
              : route.id === 'mute'
                ? `#m=${TOKEN_SHAPED}`
                : '';
          await page.goto(url(PORT.public, `/${locale}${route.path}${fragment}`));
          await expect(page.locator('html')).toHaveAttribute('lang', locale);
          await expect(page.locator('h1')).toHaveCount(1);
          if (route.id === 'unsubscribe' || route.id === 'mute') {
            // the island hydrated and scrubbed the capability from the address bar
            await expect(page.getByRole('button').first()).toBeVisible();
            // the first visible button may be the prerendered header's: wait for the island's scrub itself (fails if it never happens)
            await expect.poll(() => new URL(page.url()).hash, { timeout: 10_000 }).toBe('');
          }
          await page.evaluate(() => document.fonts.ready);

          expect(await overflowX(page), 'horizontal overflow').toBeLessThanOrEqual(0);
          const perViewport = await countPrimaryCtasPerViewport(page);
          expect(
            Math.max(...perViewport),
            `Ember CTAs per viewport ${JSON.stringify(perViewport)}`,
          ).toBeLessThanOrEqual(1);
          if (route.id === 'home') expect(perViewport[0], 'the hero CTA is in the first viewport').toBe(1);
          else expect(Math.max(...perViewport), 'no Ember on legal / consent-withdrawal views').toBe(0);

          // every image is served and decoded (crests, photo, wordmarks)
          const broken = await page.evaluate(async () => {
            const images = [...document.images];
            for (const img of images) img.loading = 'eager';
            await Promise.all(images.map((img) => img.decode().catch(() => undefined)));
            return images.filter((img) => img.naturalWidth === 0).map((img) => img.currentSrc || img.src);
          });
          expect(broken).toEqual([]);

          if (route.id === 'home') {
            // the pricing deck waits half-faded until a reader reaches it (mockup scroll deal): audit it as it is read, dealt
            await page.locator('#pricingCluster').scrollIntoViewIfNeeded();
            await expect(page.locator('#pricingCluster')).toHaveClass(/is-dealt/);
            await page.waitForTimeout(900);
          }
          await axe(page);
          if (SHOTS)
            await page.screenshot({
              path: `test-results/web-public/${route.id}-${locale}-${String(width)}.png`,
              fullPage: true,
            });
        });
      }

      test('head: canonical, hreflang alternates, preload of the active face, verbatim footer', async ({
        page,
      }) => {
        await page.goto(url(PORT.public, `/${locale}${route.path}`));
        // the approved legal texts are indexable; the imprint is not while its registration values are pending
        const indexable = ['home', 'terms', 'privacy', 'refund-policy'].includes(route.id);
        const alternates = await page
          .locator('link[rel="alternate"]')
          .evaluateAll((links) =>
            links.map((l) => `${l.getAttribute('hreflang') ?? ''} ${l.getAttribute('href') ?? ''}`),
          );
        if (indexable) {
          await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
            'href',
            `https://prometheusedu.eu/${locale}${route.path}`,
          );
          expect(alternates).toEqual([
            `az https://prometheusedu.eu/az${route.path}`,
            `ru https://prometheusedu.eu/ru${route.path}`,
            `en https://prometheusedu.eu/en${route.path}`,
            `x-default https://prometheusedu.eu/az${route.path}`,
          ]);
        } else {
          // R3a NIT: a noindex page sends one consistent signal, no canonical and no hreflang
          await expect(page.locator('link[rel="canonical"]')).toHaveCount(0);
          expect(alternates).toEqual([]);
        }
        const preloads = await page
          .locator('link[rel="preload"][as="font"]')
          .evaluateAll((links) => links.map((l) => l.getAttribute('href') ?? ''));
        expect(preloads.length).toBeGreaterThan(0);
        for (const href of preloads)
          expect(href).toMatch(
            locale === 'en' ? /plus-jakarta-sans-latin-wght/ : /inter-(latin|latin-ext|cyrillic)-wght/,
          );
        await expect(page.locator('footer')).toContainText(copyString(locale, 'footer.legal.disclaimer'));
        const noindex = page.locator('meta[name="robots"][content="noindex"]');
        await expect(noindex).toHaveCount(indexable ? 0 : 1);
      });
    });
  }
}
