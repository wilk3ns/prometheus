// P-1 (ADR-S-T7-02): TanStack Router (react adapter on preact/compat) + preact-query on Preact 11, built by Vite, in Chromium under
// `script-src 'self'; style-src 'self'`. Pass = typed route tree (compile-time controls in apps/web-{app,ops}/test/router.test.tsx),
// loader data reaches the component, the route component is a separate chunk fetched on navigation, zero console errors (guard).
import { expect, test } from '../../support/guard.ts';
import { PORT, url } from '../../support/ports.ts';

for (const [surface, port] of [
  ['app', PORT.app],
  ['ops', PORT.ops],
] as const) {
  test.describe(`P-1 web-${surface}`, () => {
    test('loads the code-split home route under the strict CSP', async ({ page, axe }) => {
      const chunks: string[] = [];
      page.on('request', (request) => {
        if (request.resourceType() === 'script') chunks.push(new URL(request.url()).pathname);
      });
      await page.goto(url(port));
      await expect(page.locator('main[data-route="home"]')).toBeVisible();
      expect(chunks.some((path) => /\/assets\/home\.lazy-[\w-]+\.js$/.test(path))).toBe(true);
      expect(chunks.some((path) => /\/assets\/index-[\w-]+\.js$/.test(path))).toBe(true);
      if (surface === 'app') await expect(page.locator('main')).toHaveAttribute('data-locale', 'en');
      await axe(page);
    });

    test('serves deep links through the SPA shell and navigates back client-side', async ({ page }) => {
      await page.goto(url(port, '/no-such-page'));
      await expect(page.getByRole('img', { name: 'Prometheus' })).toBeVisible();
      await page.getByRole('link', { name: 'Prometheus' }).click();
      await expect(page).toHaveURL(url(port, '/'));
      await expect(page.locator('main[data-route="home"]')).toBeVisible();
    });

    test('reaches the wordmark link by keyboard with a visible focus ring', async ({ page }) => {
      await page.goto(url(port));
      await page.keyboard.press('Tab');
      const link = page.getByRole('link', { name: 'Prometheus' });
      await expect(link).toBeFocused();
      expect(await link.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe('solid');
    });
  });
}
