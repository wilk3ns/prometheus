// P-1 (ADR-S-T7-02): TanStack Router (react adapter on preact/compat) + preact-query on Preact 11, built by Vite, in Chromium under
// `script-src 'self'; style-src 'self'`. Pass = typed route tree (compile-time controls in apps/web-{app,ops}/test/router.test.tsx),
// loader data reaches the component, the route component is a separate chunk fetched on navigation, zero console errors (guard).
// T7 M-B1: the student app's front door is now the guarded portal: without a session (the probe server answers the boot's
// `GET /auth/session` signed-out) every address resolves client-side to /sign-in, whose card is a code-split chunk.
import { test as unguarded, type Page } from '@playwright/test';
import { installStorageTrap, unloadAndReadClientState } from '../../support/client-state.ts';
import { expect, test } from '../../support/guard.ts';
import { PORT, url } from '../../support/ports.ts';

// T7 M-C1: the back-office's front door is the passkey sign-in card: without a session (the probe answers GET /admin/me 401, as the ops-api
// does without the cookie) every address renders it, inside the code-split route tree.
test.describe('P-1 web-ops', () => {
  const port = PORT.ops;
  const signIn = (page: Page) => page.locator('main[data-route="sign-in"]');
  const ME = /\/api\/v1\/admin\/me$/;

  test('boots signed-out into the passkey sign-in card under the strict CSP', async ({
    page,
    axe,
    expectHttpError,
  }) => {
    expectHttpError(401, ME);
    const chunks: string[] = [];
    page.on('request', (request) => {
      if (request.resourceType() === 'script') chunks.push(new URL(request.url()).pathname);
    });
    await page.goto(url(port));
    await expect(signIn(page)).toBeVisible();
    expect(chunks.some((path) => /\/assets\/home\.lazy-[\w-]+\.js$/.test(path))).toBe(true);
    expect(chunks.some((path) => /\/assets\/index-[\w-]+\.js$/.test(path))).toBe(true);
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await axe(page);
  });

  test('serves deep links through the SPA shell; the public enrolment page needs no session', async ({
    page,
    expectHttpError,
  }) => {
    expectHttpError(401, ME);
    await page.goto(url(port, '/no-such-page'));
    await expect(signIn(page)).toBeVisible();
    await page.goto(url(port, '/enrol'));
    await expect(page.locator('main[data-route="enrol"]')).toBeVisible();
  });

  test('reaches the skip link, then the wordmark link, by keyboard with a visible focus ring', async ({
    page,
    expectHttpError,
  }) => {
    expectHttpError(401, ME);
    await page.goto(url(port));
    const link = page.getByRole('link', { name: 'Prometheus back-office cockpit' });
    // the SPA renders after `load`: a Tab pressed before the link exists lands on nothing
    await expect(link).toBeVisible();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('link', { name: 'Skip to main workspace' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(link).toBeFocused();
    expect(await link.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe('solid');
  });
});

test.describe('P-1 web-app', () => {
  const port = PORT.app;
  const signIn = (page: Page) => page.locator('main[aria-labelledby="signInTitle"]');

  test('boots signed-out into the code-split sign-in route under the strict CSP', async ({ page, axe }) => {
    const chunks: string[] = [];
    page.on('request', (request) => {
      if (request.resourceType() === 'script') chunks.push(new URL(request.url()).pathname);
    });
    await page.goto(url(port));
    await expect(signIn(page)).toBeVisible();
    await expect(page).toHaveURL(url(port, '/sign-in'));
    expect(chunks.some((path) => /\/assets\/entry\.lazy-[\w-]+\.js$/.test(path))).toBe(true);
    expect(chunks.some((path) => /\/assets\/index-[\w-]+\.js$/.test(path))).toBe(true);
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await axe(page);
  });

  test('serves deep links through the SPA shell and resolves them client-side', async ({ page }) => {
    await page.goto(url(port, '/no-such-page'));
    await expect(signIn(page)).toBeVisible();
    await expect(page).toHaveURL(url(port, '/sign-in'));
  });

  test('reaches the brand link by keyboard with a visible focus ring', async ({ page }) => {
    await page.goto(url(port, '/sign-in'));
    const link = page.getByRole('link', { name: 'prometheus.' });
    await expect(link).toBeVisible();
    await page.keyboard.press('Tab');
    await expect(link).toBeFocused();
    expect(await link.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe('solid');
  });
});

// R2 NIT-B: a standing proof that the runtime guard catches TanStack's scroll-restoration write, the one storage path the dist scan's
// exact-shape exemption cannot see. The real app bundle is served with its single `scrollRestoration:!1` flipped to `!0` in transit
// (apps/web-app is untouched); the guarded run must then fail, and the unguarded evidence names the layer that caught it. The client-side
// redirect of an unknown address to /sign-in is the navigation the restoration records.
const ENABLE_SCROLL_RESTORATION = async (page: Page): Promise<{ readonly flips: number }> => {
  const seen = { flips: 0 };
  await page.route(/\/assets\/index-[\w-]+\.js$/, async (route) => {
    const response = await route.fetch();
    const body = await response.text();
    seen.flips += body.split('scrollRestoration:!1').length - 1;
    await route.fulfill({ response, body: body.replace('scrollRestoration:!1', 'scrollRestoration:!0') });
  });
  return seen;
};

test.describe('P-1 scroll restoration control (NIT-B)', () => {
  test('fails when the app router has scroll restoration on', async ({ page }) => {
    test.fail();
    await ENABLE_SCROLL_RESTORATION(page);
    await page.goto(url(PORT.app, '/no-such-page'));
    await expect(page.locator('main[aria-labelledby="signInTitle"]')).toBeVisible();
  });
});

unguarded(
  'NIT-B evidence: the flipped bundle writes sessionStorage, read back after the real unload',
  async ({ page }) => {
    const reported = await installStorageTrap(page);
    const seen = await ENABLE_SCROLL_RESTORATION(page);
    await page.goto(url(PORT.app, '/no-such-page'));
    await expect(page.locator('main[aria-labelledby="signInTitle"]')).toBeVisible();
    expect(seen.flips, 'exactly one router option in the shipped chunk').toBe(1);
    const state = await unloadAndReadClientState(page, reported);
    expect(state.sessionStorage).toBeGreaterThanOrEqual(1);
  },
);
