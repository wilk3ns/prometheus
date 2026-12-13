// ADR-S-T7-22 localized entry, in a real browser behind the edge (the web-public rows of the ruling; the HTTP precedence table is
// entry.spec.ts): an Azerbaijani visitor with a Russian browser lands on /az/, the language switch is a plain link that keeps the reader on
// /ru/ (every internal link names its locale, never `/`), an explicit /en/ is never redirected, and nothing is stored on the way.
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { installStorageTrap } from '../../support/client-state.ts';
import { originUrl } from '../../support/edge.ts';
import { resetStubs } from '../../support/edge-stubs.ts';

test.beforeEach(resetStubs);
test.use({ locale: 'ru-RU', extraHTTPHeaders: { 'X-Edge-Country': 'AZ' } });

/** Web Storage, IndexedDB databases and cookies the visit left behind (zero client storage, U-1). */
async function clientState(page: Page, context: BrowserContext) {
  const stored = await page.evaluate(async () => ({
    local: window.localStorage.length,
    session: window.sessionStorage.length,
    idb: (await indexedDB.databases()).length,
  }));
  return { ...stored, cookies: (await context.cookies()).length };
}

test('AZ visitor with a ru-RU browser: / lands on /az/ (html[lang=az])', async ({ page, context }) => {
  const writes = await installStorageTrap(page);
  await page.goto(originUrl('public', '/'));
  await expect(page).toHaveURL(originUrl('public', '/az/'));
  await expect(page.locator('html')).toHaveAttribute('lang', 'az');
  expect(await page.evaluate(() => navigator.language)).toBe('ru-RU');
  expect(writes).toEqual([]);
  expect(await clientState(page, context)).toEqual({ local: 0, session: 0, idb: 0, cookies: 0 });
});

test('switching to RU stays on /ru/, and every internal link there names /ru/', async ({ page, context }) => {
  const writes = await installStorageTrap(page);
  await page.goto(originUrl('public', '/'));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole('group', { name: 'Dil seçimi' }).first().getByRole('link', { name: 'RU' }).click();
  await expect(page).toHaveURL(originUrl('public', '/ru/'));
  await expect(page.locator('html')).toHaveAttribute('lang', 'ru');
  const hrefs = await page
    .locator('a[href^="/"]')
    .evaluateAll((links) => links.map((link) => link.getAttribute('href') ?? ''));
  expect(hrefs.length).toBeGreaterThan(8);
  for (const href of hrefs) expect(href, href).toMatch(/^\/(ru|az|en)\//);
  expect(hrefs.filter((href) => !href.startsWith('/ru/')).sort()).toEqual(
    ['/az/', '/en/', '/az/', '/en/'].sort(),
  );
  // the logo goes home in the chosen language
  await page.locator('header .brand-logo').click();
  await expect(page).toHaveURL(originUrl('public', '/ru/'));
  expect(writes).toEqual([]);
  expect(await clientState(page, context)).toEqual({ local: 0, session: 0, idb: 0, cookies: 0 });
});

test('an explicit /en/ from AZ is never redirected', async ({ page }) => {
  const response = await page.goto(originUrl('public', '/en/'));
  expect(response?.status()).toBe(200);
  await expect(page).toHaveURL(originUrl('public', '/en/'));
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
});
