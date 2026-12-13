// M-A3 in CI (no stack): the production pay. shell (`/pay/index.html`, Stripe adapter build) under the pay./apex CSP on the static probe
// server. Only the states that need no live order are asserted here; the full journey against a real core runs behind the Caddy edge
// (specs/journey/pay.spec.ts, `test:journey`). One answer is given by `page.route` with core's exact uniform 410 problem shape
// (commerce PayService `LINK_GONE`): the request the page makes is what is asserted.
import { copyString } from '@prometheus/copy/strings';
import type { Request } from '@playwright/test';
import { expect, test } from '../../support/guard.ts';
import { PORT, url } from '../../support/ports.ts';
import { overflowX } from '../../support/layout.ts';

const TOKEN = 'c'.repeat(20) + '-' + 'D'.repeat(22);

for (const width of [390, 1440] as const) {
  test(`a bare shell (no capability) asks to reopen the link, sends nothing, no Ember @ ${String(width)}`, async ({
    page,
    axe,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    const api: Request[] = [];
    page.on('request', (r) => {
      if (new URL(r.url()).pathname.startsWith('/api/')) api.push(r);
    });
    await page.goto(url(PORT.public, '/pay/'));
    await expect(page.locator('h1')).toBeVisible();
    await expect(page.locator('[data-cta="primary"]')).toHaveCount(0);
    expect(api).toEqual([]);
    await page.evaluate(() => document.fonts.ready);
    expect(await overflowX(page)).toBeLessThanOrEqual(0);
    await axe(page);
  });
}

test('the capability leaves the address bar before any request; a dead link shows the verbatim COPY-U1 text', async ({
  page,
  axe,
  expectHttpError,
}) => {
  const seen: Request[] = [];
  await page.route(url(PORT.public, '/api/v1/pay/resolve'), async (route) => {
    seen.push(route.request());
    await route.fulfill({
      status: 410,
      contentType: 'application/problem+json',
      body: JSON.stringify({ type: 'about:blank', title: 'Gone', status: 410, code: 'LINK_GONE' }),
    });
  });
  expectHttpError(410);
  await page.goto(url(PORT.public, `/pay/#${TOKEN}`));
  await expect(page.getByText(copyString('en', 'parent.pay.expired'))).toBeVisible();
  expect(page.url()).not.toContain(TOKEN);
  expect(seen).toHaveLength(1);
  expect(seen[0]?.postDataJSON()).toEqual({ token: TOKEN });
  expect(await seen[0]?.headerValue('referer')).toBeNull();
  await axe(page);
});

test('a malformed capability is refused in the page: no request at all', async ({ page }) => {
  const api: Request[] = [];
  page.on('request', (r) => {
    if (new URL(r.url()).pathname.startsWith('/api/')) api.push(r);
  });
  await page.goto(url(PORT.public, '/pay/#not-a-token'));
  await expect(page.getByText(copyString('en', 'parent.pay.expired'))).toBeVisible();
  expect(api).toEqual([]);
});
