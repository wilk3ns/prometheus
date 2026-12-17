// T8 P3 (ADR-S-T8-04, ENG-T8 §1.2 item 3): every browser origin under its runtime config, on the production builds behind the probe
// servers' strict CSP. The servers answer `/runtime-config.js` with the live-like config (support/runtime-config.ts LIVE); each case here
// swaps the file for the page (`page.route`): rehearsal (the REHEARSAL banner, the vendor entries hidden), missing (404) and invalid. A
// missing or invalid file is the app's existing transport-failure state with no API request; the static public pages stay as rendered.
import type { Page, Request } from '@playwright/test';
import { expect, test } from '../../support/guard.ts';
import { overflowX } from '../../support/layout.ts';
import { PORT, url } from '../../support/ports.ts';
import { LIVE, REHEARSAL, runtimeConfigScript } from '../../support/runtime-config.ts';
import { REHEARSAL_NOTICE } from '../../../../packages/runtime-config/src/index.ts';

const BANNER = '[data-prometheus-rehearsal]';
const WIDTHS = [390, 768, 1440] as const;
const LOCALES = ['az', 'ru', 'en'] as const;

type Variant = 'rehearsal' | 'missing' | 'invalid';

/** The same file shape the edge serves, with a value the apps must refuse (live without a Turnstile key, A1 H-1). */
const INVALID = `globalThis.__PROMETHEUS_RUNTIME__=Object.freeze(${JSON.stringify({ ...LIVE, turnstileSiteKey: null })});\n`;

async function serve(page: Page, variant: Variant): Promise<void> {
  await page.route('**/runtime-config.js', (route) =>
    variant === 'missing'
      ? route.fulfill({ status: 404, contentType: 'text/plain; charset=utf-8', body: 'not found' })
      : route.fulfill({
          status: 200,
          contentType: 'text/javascript; charset=utf-8',
          headers: { 'Cache-Control': 'no-store' },
          body: variant === 'rehearsal' ? runtimeConfigScript(REHEARSAL) : INVALID,
        }),
  );
}

function apiRequests(page: Page): Request[] {
  const seen: Request[] = [];
  page.on('request', (r) => {
    if (new URL(r.url()).pathname.startsWith('/api/')) seen.push(r);
  });
  return seen;
}

/** The banner is visible, the first thing in <body>, in flow, and nothing it precedes starts above its bottom edge. */
async function expectBannerInFlow(page: Page, sentence: string): Promise<void> {
  const banner = page.locator(BANNER);
  await expect(banner).toHaveCount(1);
  await expect(banner).toBeVisible();
  await expect(banner).toHaveAccessibleName('REHEARSAL');
  await expect(banner).toContainText(`REHEARSAL ${sentence}`);
  const layout = await banner.evaluate((el) => {
    const box = el.getBoundingClientRect();
    // every rendered box of the page that is in flow or fixed to the viewport starts at or below the banner (a skip link parked
    // off-screen, a closed drawer and other display:none or zero-size boxes are not content)
    const above = [...document.body.querySelectorAll('*')]
      .filter((node) => !el.contains(node) && node instanceof HTMLElement)
      .filter((node) => {
        const r = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        return (
          r.width > 0 &&
          r.height > 0 &&
          style.visibility !== 'hidden' &&
          r.bottom > 0 &&
          style.position !== 'absolute'
        );
      })
      .filter((node) => node.getBoundingClientRect().top < box.bottom - 0.5)
      .map((node) => `${node.tagName.toLowerCase()}.${node.className}`);
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return {
      first: el === document.body.firstElementChild,
      position: getComputedStyle(el).position,
      covered: hit === null || !el.contains(hit),
      above,
    };
  });
  expect(layout).toEqual({ first: true, position: 'static', covered: false, above: [] });
}

/** The banner's absence, by the selector and by its word. */
async function expectNoBanner(page: Page): Promise<void> {
  await expect(page.locator(BANNER)).toHaveCount(0);
  await expect(page.getByText('REHEARSAL', { exact: true })).toHaveCount(0);
}

/** The landing's pricing deck waits half-faded until a reader reaches it: audit it as it is read (specs/web-public/routes.spec.ts). */
async function settleLanding(page: Page): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  await page.locator('#pricingCluster').scrollIntoViewIfNeeded();
  await expect(page.locator('#pricingCluster')).toHaveClass(/is-dealt/);
  await page.waitForTimeout(900);
}

const ME = /\/api\/v1\/admin\/me$/;

const failureLines = (variant: 'missing' | 'invalid') =>
  variant === 'missing' ? /runtime config missing/ : /runtime config invalid: turnstileSiteKey/;

test.describe('app. (student SPA)', () => {
  test('live: no banner; the sign-in card with both providers', async ({ page, axe }) => {
    await page.goto(url(PORT.app, '/sign-in?lang=en'));
    await expect(page.locator('#signInTitle')).toBeVisible();
    await expectNoBanner(page);
    await expect(page.locator('.pm-oauth-google')).toBeVisible();
    await expect(page.locator('.pm-oauth-apple')).toBeVisible();
    await axe(page);
  });

  for (const width of WIDTHS)
    for (const locale of LOCALES)
      test(`rehearsal: the banner in ${locale} above the card, no OAuth, no overflow @ ${String(width)}`, async ({
        page,
        axe,
      }) => {
        await page.setViewportSize({ width, height: 900 });
        await serve(page, 'rehearsal');
        await page.goto(url(PORT.app, `/sign-in?lang=${locale}`));
        await expect(page.locator('#signInTitle')).toBeVisible();
        await expectBannerInFlow(page, REHEARSAL_NOTICE[locale]);
        await expect(page.locator('.pm-oauth-btn')).toHaveCount(0);
        await expect(page.locator('.pm-or')).toHaveCount(0);
        await expect(page.locator('#signInEmail')).toBeVisible();
        expect(await overflowX(page)).toBe(0);
        await axe(page);
      });

  for (const variant of ['missing', 'invalid'] as const)
    test(`${variant} config: the offline card, no API request, Retry reloads`, async ({
      page,
      axe,
      expectHttpError,
      expectConsoleError,
    }) => {
      if (variant === 'missing') expectHttpError(404, '/runtime-config.js');
      expectConsoleError(failureLines(variant));
      await serve(page, variant);
      const api = apiRequests(page);
      await page.goto(url(PORT.app, '/sign-in?lang=en'));
      await expect(page.locator('#offlineTitle')).toBeVisible();
      await expect(page.locator('#signInTitle')).toHaveCount(0);
      await expect(page.locator('.pm-brand-mark')).not.toHaveAttribute('href');
      await expectNoBanner(page);
      await axe(page);
      expect(api).toEqual([]);
      // Retry reloads the page (which asks for the file again); with a valid file the app boots
      await page.unroute('**/runtime-config.js');
      await page.getByRole('button', { name: /./ }).last().click();
      await expect(page.locator('#signInTitle')).toBeVisible();
    });
});

test.describe('ops. (back-office SPA)', () => {
  test('live: no banner; the sign-in card', async ({ page, axe, expectHttpError }) => {
    expectHttpError(401, ME);
    await page.goto(url(PORT.ops, '/'));
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expectNoBanner(page);
    await axe(page);
  });

  for (const width of WIDTHS)
    test(`rehearsal: the banner in English above the header, no overflow @ ${String(width)}`, async ({
      page,
      axe,
      expectHttpError,
    }) => {
      expectHttpError(401, ME);
      await page.setViewportSize({ width, height: 900 });
      await serve(page, 'rehearsal');
      await page.goto(url(PORT.ops, '/'));
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await expectBannerInFlow(page, REHEARSAL_NOTICE.en);
      expect(await overflowX(page)).toBe(0);
      await axe(page);
    });

  for (const variant of ['missing', 'invalid'] as const)
    test(`${variant} config: the transport-failure note with Retry, no API request`, async ({
      page,
      axe,
      expectHttpError,
      expectConsoleError,
    }) => {
      if (variant === 'missing') expectHttpError(404, '/runtime-config.js');
      expectConsoleError(failureLines(variant));
      await serve(page, variant);
      const api = apiRequests(page);
      await page.goto(url(PORT.ops, '/'));
      const note = page.getByTestId('problem');
      await expect(note).toBeVisible();
      await expect(note.getByRole('button')).toBeVisible();
      await expectNoBanner(page);
      await axe(page);
      expect(api).toEqual([]);
    });
});

test.describe('apex (prerendered public pages)', () => {
  test('live: no banner; canonical and CTAs carry the substituted origins, never the placeholder', async ({
    page,
    axe,
  }) => {
    await page.goto(url(PORT.public, '/az/'));
    await expectNoBanner(page);
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
      'href',
      'https://prometheusedu.eu/az/',
    );
    expect(await page.content()).not.toContain('site.invalid');
    await settleLanding(page);
    await axe(page);
  });

  for (const width of WIDTHS)
    for (const locale of LOCALES)
      test(`rehearsal: the banner in ${locale} above the landing, no overflow @ ${String(width)}`, async ({
        page,
        axe,
      }) => {
        await page.setViewportSize({ width, height: 900 });
        await serve(page, 'rehearsal');
        await page.goto(url(PORT.public, `/${locale}/`));
        await expectBannerInFlow(page, REHEARSAL_NOTICE[locale]);
        expect(await overflowX(page)).toBe(0);
        await settleLanding(page);
        await axe(page);
      });

  test('rehearsal on a legal page (the Base layout)', async ({ page, axe }) => {
    await serve(page, 'rehearsal');
    await page.goto(url(PORT.public, '/ru/terms/'));
    await expectBannerInFlow(page, REHEARSAL_NOTICE.ru);
    await axe(page);
  });

  for (const variant of ['missing', 'invalid'] as const)
    test(`${variant} config: the page stays as rendered, without a banner`, async ({
      page,
      expectHttpError,
      expectConsoleError,
    }) => {
      if (variant === 'missing') expectHttpError(404, '/runtime-config.js');
      expectConsoleError(failureLines(variant));
      await serve(page, variant);
      await page.goto(url(PORT.public, '/en/'));
      await expect(page.locator('#main')).toBeVisible();
      await expectNoBanner(page);
    });
});

test.describe('pay. (static shell)', () => {
  for (const width of [390, 1440] as const)
    test(`rehearsal: the banner above the shell header, no overflow @ ${String(width)}`, async ({
      page,
      axe,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await serve(page, 'rehearsal');
      await page.goto(url(PORT.public, '/pay/'));
      await expect(page.locator('h1')).toBeVisible();
      await expectBannerInFlow(page, REHEARSAL_NOTICE.en);
      expect(await overflowX(page)).toBe(0);
      await axe(page);
    });

  for (const variant of ['missing', 'invalid'] as const)
    test(`${variant} config: the transport-failure card in the shell, no API request`, async ({
      page,
      axe,
      expectHttpError,
      expectConsoleError,
    }) => {
      if (variant === 'missing') expectHttpError(404, '/runtime-config.js');
      expectConsoleError(failureLines(variant));
      await serve(page, variant);
      const api = apiRequests(page);
      await page.goto(url(PORT.public, '/pay/'));
      const card = page.locator('#payMain [role="alert"]');
      await expect(card).toBeVisible();
      await expect(card.getByRole('button')).toBeVisible();
      await expect(page.locator('#payMain [aria-busy="true"]')).toHaveCount(0);
      await expectNoBanner(page);
      await axe(page);
      expect(api).toEqual([]);
    });
});
