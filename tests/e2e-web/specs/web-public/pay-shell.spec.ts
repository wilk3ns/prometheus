// M-A3 in CI (no stack): the production pay. shell (`/pay/index.html`, Stripe adapter build) under the pay./apex CSP on the static probe
// server. Only the states that need no live order are asserted here; the full journey against a real core runs behind the Caddy edge
// (specs/journey/pay.spec.ts, `test:journey`). One answer is given by `page.route` with core's exact uniform 410 problem shape
// (commerce PayService `LINK_GONE`): the request the page makes is what is asserted.
import { copyString } from '@prometheus/copy/strings';
import type { Request } from '@playwright/test';
import { expect, test } from '../../support/guard.ts';
import { PORT, url } from '../../support/ports.ts';
import { countPrimaryCtasPerViewport, overflowX } from '../../support/layout.ts';

const TOKEN = 'c'.repeat(20) + '-' + 'D'.repeat(22);

/** core's /pay/resolve shape with fictional data (no real student). */
const ORDER = {
  order_ref: 'PRM-2027-SHELLTEST1',
  student_full_name: 'Test Student',
  lines: [
    {
      program_id: 'test:bsc-example',
      university_name: 'Example Test University',
      program_name: 'BSc Example Programme',
      source_url: 'https://www.example.org/admissions',
      admission_season: '2027-FALL',
      pricing_tier: 'T1',
      unit_price_eur_cents: 4900,
      discount_eur_cents: 0,
      effective_cash_eur_cents: 4900,
    },
  ],
  totals: {
    list_subtotal_eur_cents: 4900,
    tier1_discount_eur_cents: 0,
    promo_discount_eur_cents: 0,
    swap_credit_used_eur_cents: 0,
    promo_credit_used_eur_cents: 0,
    gross_eur_cents: 4900,
    vat_eur_cents: 0,
    net_eur_cents: 4900,
    approx_azn: 92,
    vat_block_state: 'BETA_BANK_WITHHOLDING_NOTICE',
  },
  priced_sha256: 'f'.repeat(64),
  vat_block_state: 'BETA_BANK_WITHHOLDING_NOTICE',
  requires_guardian: false,
  locale_default: 'en',
  expires_at: new Date(Date.now() + 86_400_000).toISOString(),
};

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
  expectHttpError(410, '/api/v1/pay/resolve');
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

test('R3a MED-6: a legal link opens in a new tab and the payment page keeps its order and ticked boxes', async ({
  page,
  context,
}) => {
  await page.route(url(PORT.public, '/api/v1/pay/resolve'), (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(ORDER) }),
  );
  await page.route(url(PORT.public, '/api/v1/telemetry/parent-session'), (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }),
  );
  // the new tab's apex document is answered here: this run never leaves the machine
  await context.route('https://prometheusedu.eu/**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>terms</title>' }),
  );
  await page.goto(url(PORT.public, `/pay/#${TOKEN}`));
  const box = page.locator('#pay-checkout-waiver-service_scope');
  await box.check();
  // the reassurance rows are studio text, marked release-pending (R3a MED-5)
  await expect(page.locator('[data-legal-pending="reassurance"]')).toHaveCount(1);
  const terms = page.getByRole('link', { name: /Terms of service/ });
  await expect(terms).toHaveAttribute('target', '_blank');
  await expect(terms).toHaveAttribute('rel', 'noopener noreferrer');
  const [tab] = await Promise.all([context.waitForEvent('page'), terms.click()]);
  await tab.waitForLoadState();
  expect(tab.url()).toBe('https://prometheusedu.eu/en/terms/');
  await tab.close();
  expect(page.url()).toBe(url(PORT.public, '/p/'));
  await expect(page.locator('h1')).toContainText('Test Student');
  await expect(box).toBeChecked();
});

// T7 M-A3R: the ported page with a live <18 order, in the long locales and at every width, under the pay. CSP: axe WCAG 2.1 AA, no
// horizontal overflow, exactly one Ember CTA in view at most. This production build has no Stripe key, so the payment card shows its
// "form did not load" line (the Element itself is proven by the env-gated Stripe spec, the stand-in by the journey).
for (const locale of ['az', 'ru'] as const) {
  for (const width of [390, 768, 1440] as const) {
    test(`a live <18 order renders the ported page clean (${locale} @ ${String(width)})`, async ({
      page,
      axe,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.route(url(PORT.public, '/api/v1/pay/resolve'), (route) =>
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ...ORDER,
            requires_guardian: true,
            locale_default: locale,
            vat_block_state: 'VAT_18_INCLUDED_BADGE',
          }),
        }),
      );
      await page.route(url(PORT.public, '/api/v1/telemetry/parent-session'), (route) =>
        route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }),
      );
      await page.goto(url(PORT.public, `/pay/#${TOKEN}`));
      await expect(page.locator('html')).toHaveAttribute('lang', locale);
      await expect(page.locator('#payGuardianCard')).toBeVisible();
      await expect(page.locator('.official-pill-link')).toHaveAttribute('target', '_blank');
      await expect(page.locator('#payTtlPill')).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      expect(await overflowX(page), 'horizontal overflow').toBeLessThanOrEqual(0);
      expect(Math.max(...(await countPrimaryCtasPerViewport(page)))).toBeLessThanOrEqual(1);
      await axe(page);
      // the reassurance accordion: one row open, a second tap closes it
      const first = page.locator('.acc-trigger').first();
      await expect(first).toHaveAttribute('aria-expanded', 'true');
      await first.click();
      await expect(first).toHaveAttribute('aria-expanded', 'false');
    });
  }
}
