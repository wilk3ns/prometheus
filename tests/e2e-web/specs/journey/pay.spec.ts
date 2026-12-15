// ENG-T7 M-A3: the parent pay journey on pay.prometheusedu.localhost through the real Caddy edge and a real apps/core (no API mock).
// Every test runs under the ADR-S-T7-16 auto-guard (support/guard.ts: console errors, page errors, CSP violations, off-origin requests or
// navigations, client storage before or after consent, cookies included). Per locale x width: the capability is scrubbed from the address
// bar before any request, the consent boxes are unticked on first paint (and again after the link is reopened), axe WCAG 2.1 AA is clean on
// the order, the decline drawer and the paid screen, no horizontal overflow, at most one Ember CTA per viewport and none on the Parent
// Pulse, the whole payment works keyboard-only, no request carries a Referer or the token outside a POST body.
import { copyString, renderCopyString } from '@prometheus/copy/strings';
import type { Page, Request } from '@playwright/test';
import { expectConsentUncheckedOnFirstPaint } from '../../support/consent.ts';
import { originUrl } from '../../support/edge.ts';
import { expect, test } from '../../support/guard.ts';
import { countPrimaryCtasPerViewport, overflowX } from '../../support/layout.ts';
import { seedParentLink, settlePaid, type PayLocale } from '../../support/pay-seed.ts';

const LOCALES: readonly PayLocale[] = ['az', 'ru', 'en'];
const WIDTHS = [390, 768, 1440] as const;
const SHOTS = 'test-results/pay-journey';
const PRIMARY = '[data-cta="primary"]';
const SERVICE_SCOPE = '#pay-checkout-waiver-service_scope';
const IMMEDIATE = '#pay-checkout-waiver-immediate_delivery';
const GUARDIAN = '#pay-checkout-guardian-checkbox';
/** The card fields: the local stand-in draws the mockup's own `.card-grid` (ids from vault mockup/pay.html), labelled per locale. */
const CARD = '#payCardNumber';
const EXPIRY = '#payCardExp';
const CVC = '#payCardCvc';
/** The token may travel in these POST bodies only (ADR-S-T7-13). */
const TOKEN_BODIES = new Set([
  '/api/v1/pay/resolve',
  '/api/v1/pay/checkout',
  '/api/v1/pay/status',
  '/api/v1/telemetry/parent-session',
  '/api/v1/feedback/parent/start',
]);

/** A fresh client IP per test (the edge forwards `cf-connecting-ip`): the pay routes' 10/min/IP limit never couples two tests or runs. */
test.beforeEach(async ({ context }) => {
  const octet = (): string => String(1 + Math.floor(Math.random() * 254));
  await context.setExtraHTTPHeaders({
    'cf-connecting-ip': `10.${octet()}.${octet()}.${octet()}`,
    'x-test-ip-country': 'AZ',
  });
});

const payUrl = (token: string): string => originUrl('pay', `/p/#${token}`);

/** Records every request: no Referer anywhere, the token only inside the allowed POST bodies. */
function watchRequests(page: Page): Request[] {
  const seen: Request[] = [];
  page.on('request', (request) => seen.push(request));
  return seen;
}

async function expectTokenContained(seen: readonly Request[], token: string): Promise<void> {
  for (const request of seen) {
    const path = new URL(request.url()).pathname;
    const headers = await request.allHeaders();
    // Chromium reports an empty `referer` entry for some fetches under `no-referrer`: nothing is sent either way
    expect(headers['referer'] ?? '', `Referer on ${request.method()} ${path}`).toBe('');
    expect(request.url(), 'token in a URL').not.toContain(token);
    expect(JSON.stringify(headers), `token in the headers of ${path}`).not.toContain(token);
    if (!TOKEN_BODIES.has(path))
      expect(request.postData() ?? '', `token in the body of ${path}`).not.toContain(token);
  }
}

/** Presses Tab until `selector` has focus (proves keyboard reachability in document order), at most `limit` presses. */
async function tabTo(page: Page, selector: string, limit = 80): Promise<void> {
  for (let i = 0; i < limit; i += 1) {
    if (await page.locator(selector).evaluate((el) => el === document.activeElement)) return;
    await page.keyboard.press('Tab');
  }
  throw new Error(`${selector} not reachable with Tab`);
}

async function expectLayout(page: Page, maxEmber: number): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  expect(await overflowX(page), 'horizontal overflow').toBeLessThanOrEqual(0);
  const perViewport = await countPrimaryCtasPerViewport(page);
  expect(
    Math.max(...perViewport),
    `Ember CTAs per viewport ${JSON.stringify(perViewport)}`,
  ).toBeLessThanOrEqual(maxEmber);
}

for (const locale of LOCALES) {
  for (const width of WIDTHS) {
    // az and en run the <18 path (guardian name, email and authorisation), ru the adult path
    const minor = locale !== 'ru';
    test(`${locale} @ ${String(width)}: order, confirmations, keyboard payment, paid + Parent Pulse`, async ({
      page,
      axe,
      expectHttpError,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      const link = await seedParentLink({ locale, minor });
      const seen = watchRequests(page);

      // first paint: every consent box unticked, and again after the link is opened a second time
      await expectConsentUncheckedOnFirstPaint(page, payUrl(link.token), minor ? 3 : 2, {
        reopen: 'navigate',
      });
      expect(page.url(), 'the capability is scrubbed from the address bar').toBe(originUrl('pay', '/p/'));
      await expect(page.locator('html')).toHaveAttribute('lang', locale);
      await expect(page.locator('h1')).toHaveText(
        renderCopyString(
          locale,
          'parent.pay.title',
          { student_full_name: link.studentName },
          { escape: 'none' },
        ),
      );
      await expect(page.getByText(copyString(locale, 'checkout.waiver.service_scope'))).toBeVisible();
      await expect(page.getByText(copyString(locale, 'checkout.waiver.immediate_delivery'))).toBeVisible();
      await expect(page.locator(CARD)).toBeVisible();
      await expectLayout(page, 1);
      await axe(page);
      await page.screenshot({ path: `${SHOTS}/order-${locale}-${String(width)}.png`, fullPage: true });

      // the reopened page starts unticked: a Pay tap without the confirmations points calmly at the first missing one
      // (aria-disabled, not disabled: the CTA stays tappable so it can guide; Playwright's actionability check must be skipped)
      await page.locator(PRIMARY).click({ force: true });
      await expect(page.locator(SERVICE_SCOPE)).toBeFocused();
      await expect(page.locator('#payForgivingHelper')).toBeVisible();
      await expect(page.locator('#payForgivingHelper')).not.toBeEmpty();

      // keyboard only from here: Tab to each control in document order, Space ticks, typing fills
      await tabTo(page, SERVICE_SCOPE);
      await page.keyboard.press('Space');
      await tabTo(page, IMMEDIATE);
      await page.keyboard.press('Space');
      if (minor) {
        await tabTo(page, '#pay-guardian-name');
        await page.keyboard.type('Rena Aliyeva');
        await tabTo(page, '#pay-guardian-email');
        await page.keyboard.type('rena.parent@example.test');
        await tabTo(page, GUARDIAN);
        await page.keyboard.press('Space');
      }
      for (const box of minor ? [SERVICE_SCOPE, IMMEDIATE, GUARDIAN] : [SERVICE_SCOPE, IMMEDIATE])
        await expect(page.locator(box)).toBeChecked();
      await tabTo(page, 'input[inputmode="numeric"] >> nth=0');
      await page.keyboard.type('4242 4242 4242 4242');
      await page.keyboard.press('Tab');
      await page.keyboard.type('12 / 34');
      await page.keyboard.press('Tab');
      await page.keyboard.type('123');
      await tabTo(page, PRIMARY);
      await expect(page.locator(PRIMARY)).toContainText('€');
      const checkout = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/v1/pay/checkout');
      await page.keyboard.press('Enter');
      const answer = await checkout;
      expect(answer.status()).toBe(200);
      const secret = String(
        ((await answer.json()) as Record<string, unknown>)['payment_intent_client_secret'],
      );

      // Stripe's part (stripe-fake + signed webhook): the order turns PAID before the parent answers the Pulse
      await settlePaid(secret);
      const done = page.getByRole('heading', { level: 1 });
      await expect(done).toBeFocused();
      await expect(page.locator(PRIMARY), 'zero Ember on the paid screen and the Parent Pulse').toHaveCount(
        0,
      );
      await expectLayout(page, 0);
      await axe(page);
      await page.screenshot({ path: `${SHOTS}/paid-${locale}-${String(width)}.png`, fullPage: true });

      // the Pulse (shown once /pay/status says PAID): one answer, keyboard; the server's single-use pm_pfb cookie is spent by the answer
      const scale = page.locator('#pulseClearBtn');
      await expect(scale).toBeVisible({ timeout: 15_000 });
      await tabTo(page, 'button[aria-pressed] >> nth=3'); // the 3 language buttons come first, then the scale
      await expect(scale).toBeFocused();
      const feedback = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/v1/feedback/parent');
      await page.keyboard.press('Enter');
      expect((await feedback).status()).toBe(201);
      await expect(page.getByRole('status').filter({ hasText: /\S/ }).last()).toBeVisible();
      await axe(page);

      // checkout_started (funnel step 6) went out Referer-free with a scrubbed path, under the parent nonce
      const telemetry = seen.filter((r) => new URL(r.url()).pathname === '/api/v1/telemetry/events');
      expect(telemetry.length, 'one telemetry batch').toBeGreaterThanOrEqual(1);
      const batch = telemetry.map((r) => r.postData() ?? '').join('\n');
      expect(batch).toContain('"checkout_started"');
      expect(batch).toContain('"landing_path":"/p/[REDACTED]"'); // telemetry-core's client scrub
      expect(await telemetry[0]?.headerValue('x-ptn')).toBeTruthy();
      await expectTokenContained(seen, link.token);

      // the same link once paid: 410 LINK_GONE with detail PAID (T7 M-0.2a) is the "already paid" screen, never "expired"
      // (leave first: from /p/, /p/#<token> would only be a same-document fragment change)
      expectHttpError(410, '/api/v1/pay/resolve');
      await page.goto('about:blank');
      await page.goto(payUrl(link.token));
      // no order, so no order language: the browser's (Desktop Chrome profile: en-US)
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('This order has already been paid');
      await expect(page.getByText(copyString('en', 'parent.pay.expired'))).toHaveCount(0);
    });
  }
}

test('AZ bank soft-decline: the verbatim drawer, axe clean, another card succeeds', async ({ page, axe }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  const link = await seedParentLink({ locale: 'az', minor: false });
  await page.goto(payUrl(link.token));
  await page.locator(SERVICE_SCOPE).check();
  await page.locator(IMMEDIATE).check();
  await page.locator(CARD).fill('4000 0000 0000 0002');
  await page.locator(EXPIRY).fill('12 / 34');
  await page.locator(CVC).fill('123');
  await page.locator(PRIMARY).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('heading')).toHaveText(copyString('az', 'parent.pay.decline_title'));
  await expect(dialog).toContainText(copyString('az', 'parent.pay.decline_tips'));
  await expect(dialog.locator(PRIMARY), 'no Ember in the drawer').toHaveCount(0);
  await axe(page);
  await page.screenshot({ path: `${SHOTS}/decline-az-390.png` });
  await dialog.getByRole('button').last().click();
  await expect(dialog).toBeHidden();
  await expect(page.locator(CARD)).toHaveValue('');
  await page.locator(CARD).fill('4242 4242 4242 4242');
  await page.locator(EXPIRY).fill('12 / 34');
  await page.locator(CVC).fill('123');
  const checkout = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/v1/pay/checkout');
  await page.locator(PRIMARY).click();
  const answer = await checkout;
  expect(answer.status()).toBe(200);
  await settlePaid(
    String(((await answer.json()) as Record<string, unknown>)['payment_intent_client_secret']),
  );
  await expect(page.getByRole('heading', { level: 1 })).toBeFocused();
});

test('switching language asks for the confirmations again (they bind the text shown) and keeps the guardian fields', async ({
  page,
}) => {
  const link = await seedParentLink({ locale: 'az', minor: true });
  await page.goto(payUrl(link.token));
  await page.locator(SERVICE_SCOPE).check();
  await page.getByLabel(copyString('az', 'checkout.guardian.name_label')).fill('Rena Aliyeva');
  await page.getByRole('button', { name: /EN/ }).click();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.getByText(copyString('en', 'checkout.waiver.service_scope'))).toBeVisible();
  await expect(page.locator(SERVICE_SCOPE)).not.toBeChecked();
  await expect(page.getByLabel(copyString('en', 'checkout.guardian.name_label'))).toHaveValue('Rena Aliyeva');
});

test('an unknown, expired or used capability is the uniform 410 with the verbatim expiry text', async ({
  page,
  axe,
  expectHttpError,
}) => {
  expectHttpError(410, '/api/v1/pay/resolve');
  await page.goto(payUrl('A'.repeat(43)));
  expect(page.url()).toBe(originUrl('pay', '/p/'));
  await expect(page.locator('html')).toHaveAttribute('lang', 'en'); // the browser's language (no order states one)
  await expect(page.getByText(copyString('en', 'parent.pay.expired'))).toBeVisible();
  await expect(page.locator(PRIMARY)).toHaveCount(0);
  await axe(page);
  await page.screenshot({ path: `${SHOTS}/gone-en-1280.png` });
});

test.describe('a Russian-language phone', () => {
  test.use({ locale: 'ru-RU' });
  test('reads the dead-link message in Russian before any order exists', async ({
    page,
    expectHttpError,
  }) => {
    expectHttpError(410, '/api/v1/pay/resolve');
    await page.goto(payUrl('B'.repeat(43)));
    await expect(page.locator('html')).toHaveAttribute('lang', 'ru');
    await expect(page.getByText(copyString('ru', 'parent.pay.expired'))).toBeVisible();
  });
});

test('the /p/<token> path form is scrubbed and resolved the same way; a bare /p/ asks to reopen the link', async ({
  page,
}) => {
  const link = await seedParentLink({ locale: 'en', minor: false });
  await page.goto(originUrl('pay', `/p/${link.token}`));
  expect(page.url()).toBe(originUrl('pay', '/p/'));
  await expect(page.locator('h1')).toContainText(link.studentName);
  await page.goto(originUrl('pay', '/p/'));
  await expect(page.locator('h1')).toBeVisible();
  await expect(page.locator(PRIMARY)).toHaveCount(0);
});
