// ENG-T7 M-B3 (part 2): Stage 3 Shortlist & Pay (`/checkout`, port of vault mockup/dashboard.html #viewCheckout + its modals) through the
// REAL local stack: the Caddy edge serving the local-adapter builds of apps/web-app (app.) and apps/web-public (pay.), and a real
// apps/core on a scratch database. Each test seeds its own `student-matched` applicant (`pnpm e2e:seed`), signs in by the Mailpit code,
// shortlists programs on the real matches view and continues to the checkout.
//   - Pay Myself, az/ru/en x 390/768/1440: consent first paint (unticked, reload), every ledger figure = the quote's field, the calm
//     helper on the first missing confirmation, keyboard ticks, the local card stand-in, POST /orders (hashed attestations), Stripe's part
//     played by core's stripe-fake + the signed webhook, then the paid panel from GET /orders/:id (PAID); axe, no overflow, <=1 Ember per
//     viewport, checkout_started sent once, under the auto-guard (zero storage, only the session cookie, nothing off-origin, no CSP report);
//   - AZ bank soft-decline: the verbatim drawer (COPY-U1), keyboard trap + Escape, "Use another card" resets, a good card then pays;
//   - Parent pays: POST /orders/parent-link mints the link (copy, Telegram share, TTL), the PARENT opens it on pay. in their own browser
//     context and pays; the student's panel turns paid by itself (order poll);
//   - the 9:16 story: the modal from real counts, a 1080x1920 PNG drawn client-side, kept as a sample in .mockup-compare-keep/;
//   - mockup comparison (1440 / 390): band heights, pixel diff and interaction parity of the checkout view and the two modals, kept as
//     app-checkout-* pairs.
//   needs: the playwright.journey.config.ts header stack (local-adapter web-app AND web-public builds mounted by the edge, core with
//   PAY_PUBLIC_ORIGIN = the edge's pay. origin), plus INFRA_PROFILE=local PG_DATABASE=<scratch> CORE_HTTP_PORT=<core> and
//   PROMETHEUS_VAULT_DIR (the seed's catalogue fixtures and the mockup).
import type { Browser, BrowserContext, Page, Response } from '@playwright/test';
import { copySha256 } from '@prometheus/copy';
import { copyString } from '@prometheus/copy/strings';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expectConsentUncheckedOnFirstPaint } from '../../support/consent.ts';
import { HOST, originUrl } from '../../support/edge.ts';
import { expect, test } from '../../support/guard.ts';
import { countPrimaryCtasPerViewport, overflowX } from '../../support/layout.ts';
import {
  OUT,
  KEEP,
  keep,
  mockupPage,
  pixelDiff,
  serveMockup,
  settle,
  unionBox,
} from '../../support/mockup-compare.ts';
import { api, voiceIntake } from '../../../e2e/support/smoke-kit.ts';
import { settlePaid, signIn as signInApi } from '../../support/pay-seed.ts';
import { serverEventsOf } from '../../support/telemetry-stream.ts';

type Locale = 'az' | 'ru' | 'en';
const LOCALES: readonly Locale[] = ['az', 'ru', 'en'];
const WIDTHS = [390, 768, 1440] as const;
const MAILPIT = process.env['MAILPIT_HTTP_URL'] ?? 'http://localhost:8025';
const VAULT = process.env['PROMETHEUS_VAULT_DIR'];
const HERE = import.meta.dirname;
const ROOT = join(HERE, '../../../..');
const FONT_ASSETS = join(ROOT, 'apps/web-public/dist/client/_astro');
const SHOTS = 'test-results/checkout-journey';
const PRIMARY = '[data-cta="primary"]';
const SERVICE_SCOPE = '#checkout-checkout-waiver-service_scope';
const IMMEDIATE = '#checkout-checkout-waiver-immediate_delivery';
/** The mockup's own button words (apps/web-app/src/mockup/dashboard-copy.ts, byte-checked against the vault). */
const CONTINUE = { en: 'Continue to Checkout', az: 'Ödənişə keç', ru: 'Перейти к оплате' } as const;

test.use({ appSession: HOST.app });
test.beforeEach(async ({ context }) => {
  const octet = (): string => String(1 + Math.floor(Math.random() * 254));
  await context.setExtraHTTPHeaders({
    'cf-connecting-ip': `10.${octet()}.${octet()}.${octet()}`,
    'x-test-ip-country': 'AZ',
  });
});

const app = (path: string): string => originUrl('app', path);

/** A `student-matched` applicant through the real surfaces only (the seed never writes to the database). */
function seedStudent(): string {
  return seedStudentWithId().email;
}

/** The journey student (scripts/edge/seed.ts: e-mail OTP sign-up, Profile Gate, signed voice intake), with the applicant id it printed. */
function seedStudentWithId(): { readonly email: string; readonly applicantId: string } {
  const email = `checkout.${randomUUID().slice(0, 12)}@example.test`;
  const out = execFileSync(
    process.execPath,
    [
      'scripts/with-local-env.mjs',
      'node',
      '--conditions=@prometheus/source',
      '--import',
      'tsx',
      'scripts/edge/seed.ts',
      '--email',
      email,
    ],
    { cwd: ROOT, stdio: 'pipe', env: process.env, encoding: 'utf8' },
  );
  const line = out
    .trim()
    .split('\n')
    .reverse()
    .find((l) => l.trim().startsWith('{'));
  const applicantId = (JSON.parse(line ?? '{}') as { applicant_id?: string }).applicant_id ?? '';
  expect(applicantId, 'the seed names its applicant').toMatch(/^[0-9a-f-]{36}$/);
  return { email, applicantId };
}

async function otpFor(email: string, after: number): Promise<string> {
  for (let i = 0; i < 100; i += 1) {
    const found = (await (
      await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:"${email}"`)}`)
    ).json()) as { messages: { Subject: string; Created: string }[] };
    const otp = found.messages
      .filter((m) => Date.parse(m.Created) >= after)
      .map((m) => /(\d{6})/.exec(m.Subject)?.[1])
      .find((x) => x !== undefined);
    if (otp !== undefined) return otp;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`no sign-in code for ${email} in Mailpit`);
}

async function signIn(page: Page, email: string, locale: Locale): Promise<void> {
  const after = Date.now() - 1000;
  await page.goto(app(`/sign-in?lang=${locale}`));
  await page.locator('#signInEmail').fill(email);
  await page.locator('.pm-email-form button[type="submit"]').click();
  await expect(page.locator('#signInCode')).toBeVisible();
  await page.locator('#signInCode').fill(await otpFor(email, after));
  await page.locator('.pm-email-form button[type="submit"]').click();
  await expect(page.locator('.match-card').first()).toBeVisible({ timeout: 15_000 });
  const narrow = (page.viewportSize()?.width ?? 1440) <= 820;
  if (narrow) await page.locator('.mobile-topbar .icon-btn-dark').click();
  await page.locator(`.rail-lang-btn[lang="${locale}"]`).click();
  if (narrow) await page.keyboard.press('Escape');
  await expect(page.locator('html')).toHaveAttribute('lang', locale);
}

const quoteAnswer = (page: Page): Promise<Response> =>
  page.waitForResponse((r) => new URL(r.url()).pathname === '/api/v1/cart/quote');

/** Shortlists the first `n` cards (n >= 2; the one-program cart in between is the server's 422, declared), then opens the checkout. */
async function toCheckout(
  page: Page,
  locale: Locale,
  n: number,
  expectHttpError: (status: number, target: string) => void,
): Promise<void> {
  expectHttpError(422, '/api/v1/cart/quote');
  for (let i = 0; i < n; i += 1) {
    const answered = quoteAnswer(page);
    const button = page.locator('.match-card').nth(i).locator('.shortlist-btn');
    await button.focus();
    await page.keyboard.press('Enter');
    await answered;
    await expect(button).toHaveAttribute('aria-pressed', 'true');
  }
  const quoted = quoteAnswer(page);
  await page.getByRole('button', { name: new RegExp(CONTINUE[locale]) }).click();
  await expect(page).toHaveURL(app('/checkout'));
  expect((await quoted).status()).toBe(201);
  await expect(page.locator('#checkoutFeeLedger')).toBeVisible();
}

async function expectLayout(page: Page, maxEmber = 1): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  const wide = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('body *')]
      .filter((el) => el.getBoundingClientRect().right > document.documentElement.clientWidth + 1)
      .slice(0, 5)
      .map((el) => `${el.tagName.toLowerCase()}#${el.id}.${[...el.classList].join('.')}`),
  );
  expect(await overflowX(page), `horizontal overflow: ${wide.join(' ')}`).toBeLessThanOrEqual(0);
  const perViewport = await countPrimaryCtasPerViewport(page);
  expect(
    Math.max(0, ...perViewport),
    `Ember CTAs per viewport ${JSON.stringify(perViewport)}`,
  ).toBeLessThanOrEqual(maxEmber);
}

/** Presses Tab until `selector` has focus (keyboard reachability in document order). */
async function tabTo(page: Page, selector: string, limit = 120): Promise<void> {
  for (let i = 0; i < limit; i += 1) {
    if (await page.locator(selector).evaluate((el) => el === document.activeElement)) return;
    await page.keyboard.press('Tab');
  }
  throw new Error(`${selector} not reachable with Tab`);
}

interface Quote {
  readonly quote_id: string;
  readonly lines: readonly { readonly unit_price_eur_cents: number }[];
  readonly list_subtotal_eur_cents: number;
  readonly gross_eur_cents: number;
  readonly approx_azn: number;
  readonly vat_block_state: string | null;
  readonly tier1_discount_eur_cents: number;
  readonly campaign: { readonly label_key: string; readonly percent: number } | null;
}

const eur = (cents: number): string => `€${(cents / 100).toFixed(2)}`;

/** Every figure of the ledger is the quote's field (no client price). */
async function expectLedger(page: Page, quote: Quote): Promise<void> {
  await expect(page.locator('#checkoutTotalEur')).toHaveText(eur(quote.gross_eur_cents));
  await expect(page.locator('#checkoutTotalAzn')).toHaveText(`≈ ${String(quote.approx_azn)} AZN*`);
  await expect(page.locator('#checkoutFeeLedger .ledger-line').first()).toContainText(
    eur(quote.list_subtotal_eur_cents),
  );
  for (const line of quote.lines)
    await expect(
      page.locator('.checkout-item-price', { hasText: eur(line.unit_price_eur_cents) }).first(),
    ).toBeVisible();
  await expect(page.locator('#paySecurelyBtn')).toContainText(eur(quote.gross_eur_cents));
  // ADR-S-T7-23b: the campaign line is the server's: its words for the campaign, its discount cents, and that discount IS the server's
  // percent of the list subtotal (the client computes nothing; this checks the server's answer is one campaign, consistently)
  if (quote.campaign !== null) {
    const offerLine = page.getByTestId('ledger-offer-line');
    await expect(offerLine).toContainText(`-${eur(quote.tier1_discount_eur_cents)}`);
    if (quote.campaign.label_key === 'campaign.founding_beta')
      await expect(offerLine.locator('[data-copy-pending="offer-founding-beta"]')).not.toHaveText('');
    else await expect(offerLine).toContainText(`−${String(quote.campaign.percent)}%`);
    expect(quote.tier1_discount_eur_cents).toBe(
      Math.round((quote.list_subtotal_eur_cents * quote.campaign.percent) / 100),
    );
  }
}

async function fillCard(page: Page, number: string): Promise<void> {
  await page.locator('#cardNumberInput').fill(number);
  await page.locator('#cardExpInput').fill('12 / 34');
  await page.locator('#cardCvcInput').fill('123');
}

for (const locale of LOCALES) {
  for (const width of WIDTHS) {
    test(`pay myself ${locale} @ ${String(width)}: ledger = quote, consents, keyboard, card, paid panel from the server`, async ({
      page,
      axe,
      expectHttpError,
    }) => {
      test.setTimeout(180_000);
      await page.setViewportSize({ width, height: 900 });
      const sent: string[] = [];
      page.on('request', (r) => {
        if (new URL(r.url()).pathname === '/api/v1/telemetry/events') sent.push(r.postData() ?? '');
      });
      const seeded = seedStudentWithId();
      await signIn(page, seeded.email, locale);
      await toCheckout(page, locale, 2, expectHttpError);

      // consent first paint: unticked, and unticked again after a reload (no restored tick); the reload re-quotes
      // (?lang=: the entry language; the rail's language at sign-in is not written to the account when it already shows)
      await expectConsentUncheckedOnFirstPaint(page, app(`/checkout?lang=${locale}`), 2);
      const quoted = quoteAnswer(page);
      await page.goto(app(`/checkout?lang=${locale}`));
      const quote = (await (await quoted).json()) as Quote;
      await expect(page.locator(SERVICE_SCOPE)).not.toBeChecked();
      await expect(page.getByText(copyString(locale, 'checkout.waiver.service_scope'))).toBeVisible();
      await expect(page.getByText(copyString(locale, 'checkout.waiver.immediate_delivery'))).toBeVisible();
      if (quote.vat_block_state === 'BETA_BANK_WITHHOLDING_NOTICE')
        await expect(page.locator('#checkoutVatBlock')).toContainText(
          copyString(locale, 'checkout.vat.beta_notice'),
        );
      await expectLedger(page, quote);
      await expect(page.locator('#cardNumberInput')).toBeVisible();
      await expectLayout(page);
      await axe(page);
      await page.screenshot({ path: `${SHOTS}/checkout-${locale}-${String(width)}.png`, fullPage: true });

      // a Pay tap without the confirmations points calmly at the first missing one
      await page.locator(PRIMARY).click({ force: true });
      await expect(page.locator(SERVICE_SCOPE)).toBeFocused();
      await expect(page.locator('#checkoutForgivingHelper')).toBeVisible();

      // keyboard only: Space ticks each box in document order, typing fills the card, Enter pays
      await tabTo(page, SERVICE_SCOPE);
      await page.keyboard.press('Space');
      await tabTo(page, IMMEDIATE);
      await page.keyboard.press('Space');
      await expect(page.locator(SERVICE_SCOPE)).toBeChecked();
      await expect(page.locator(IMMEDIATE)).toBeChecked();
      await tabTo(page, '#cardNumberInput');
      await page.keyboard.type('4242 4242 4242 4242');
      await page.keyboard.press('Tab');
      await page.keyboard.type('12 / 34');
      await page.keyboard.press('Tab');
      await page.keyboard.type('123');
      await tabTo(page, '#paySecurelyBtn');
      const ordered = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/v1/orders');
      await page.keyboard.press('Enter');
      const order = await ordered;
      expect(order.status()).toBe(201);
      const body = JSON.parse(order.request().postData() ?? '{}') as Record<string, unknown>;
      expect(body['quote_id']).toBe(quote.quote_id);
      expect(JSON.stringify(body)).not.toMatch(/cents|price|amount/);
      const created = (await order.json()) as { order_ref: string; payment_intent_client_secret: string };

      // Stripe's part (stripe-fake + the signed webhook): the order turns PAID; the panel follows GET /orders/:id
      await expect(page.locator('#checkoutSettling')).toBeVisible();
      await settlePaid(created.payment_intent_client_secret);
      await expect(page.locator('#orderPaidPanel')).toBeVisible({ timeout: 30_000 });
      await expect(page.locator('#paidTitle')).toBeFocused();
      await expect(page.locator('#paidReceiptSummary')).toContainText(created.order_ref);
      await expect(page.locator('#paidReceiptSummary')).toContainText(eur(quote.gross_eur_cents));
      await expectLayout(page);
      await axe(page);
      await page.screenshot({ path: `${SHOTS}/paid-${locale}-${String(width)}.png`, fullPage: true });
      // funnel step 6 went out (the seeded account has analytics on) — once
      await page.evaluate(() => new Promise((r) => setTimeout(r, 300)));
      expect(sent.join('\n').match(/"checkout_started"/g)?.length ?? 0).toBe(1);
      // G5 (M-D item 3): the SERVER-authoritative funnel events of this student, by their real names, in funnel order: the sign-up and
      // the intake (the seed), the in-browser shortlist, the payment (the webhook); read from the server's own telemetry stream
      await expect
        .poll(() => serverEventsOf(seeded.applicantId).includes('order_paid'), { timeout: 20_000 })
        .toBe(true);
      const events = serverEventsOf(seeded.applicantId);
      const first = (name: string): number => events.indexOf(name);
      for (const name of ['account_registered', 'intake_completed', 'match_shortlisted', 'order_paid'])
        expect(first(name), name).toBeGreaterThanOrEqual(0);
      expect(first('account_registered')).toBeLessThan(first('intake_completed'));
      expect(first('intake_completed')).toBeLessThan(first('match_shortlisted'));
      expect(first('match_shortlisted')).toBeLessThan(first('order_paid'));
    });
  }
}

/** The Profile Gate's PUT for an API-seeded student (the two required consents, hashed from COPY-U1 en). */
async function completeProfileApi(token: string): Promise<number> {
  return (
    await api('PUT', '/api/v1/profile/completion', {
      token,
      body: {
        full_name_latin: 'Aysel Mammadova',
        dob: '2000-01-01',
        citizenship_country: 'AZ',
        residence_country: 'AZ',
        preferred_language: 'en',
        consents: (['auth.signup.terms', 'auth.signup.non_eu_confirm'] as const).map((key, i) => ({
          kind: i === 0 ? 'TERMS_PRIVACY' : 'NON_EU_CONFIRM',
          copy_key: key,
          copy_sha256: copySha256('en', key),
        })),
      },
    })
  ).status;
}

test('docs/12 consent: after the student opts out of analytics, no server funnel event is emitted for them (controls: their sign-up before the opt-out is, and an opted-in student completing later is)', async () => {
  const student = await signInApi(`apps.${randomUUID().slice(0, 12)}@example.test`);
  await expect.poll(() => serverEventsOf(student.applicantId).includes('account_registered')).toBe(true);
  expect(await completeProfileApi(student.token)).toBe(200);
  expect(
    (
      await api('PATCH', '/api/v1/me/privacy', {
        token: student.token,
        body: { analytics_opt_out: true },
      })
    ).status,
  ).toBe(200);
  // the intake completes on the server (its matches are persisted), but an opted-out student's step is never written
  expect((await voiceIntake(student, 'BACHELOR_ATTESTAT')).length).toBeGreaterThan(0);
  // the positive control on the same path, AFTER it: an opted-in student's intake_completed is seen in the stream, so an event the
  // opted-out intake had emitted would have been there too (not a bare wait)
  const control = await signInApi(`apps.${randomUUID().slice(0, 12)}@example.test`);
  expect(await completeProfileApi(control.token)).toBe(200);
  expect((await voiceIntake(control, 'BACHELOR_ATTESTAT')).length).toBeGreaterThan(0);
  await expect
    .poll(() => serverEventsOf(control.applicantId).includes('intake_completed'), { timeout: 20_000 })
    .toBe(true);
  const events = serverEventsOf(student.applicantId);
  expect(events).toContain('account_registered');
  expect(events).not.toContain('intake_completed');
});

test('AZ bank soft-decline: the verbatim drawer, keyboard trap + Escape, another card pays', async ({
  page,
  axe,
  expectHttpError,
}) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, seedStudent(), 'en');
  await toCheckout(page, 'en', 2, expectHttpError);
  await page.locator(SERVICE_SCOPE).check();
  await page.locator(IMMEDIATE).check();
  await fillCard(page, '4000 0000 0000 0002');
  const orderPosts: string[] = [];
  page.on('request', (r) => {
    if (new URL(r.url()).pathname === '/api/v1/orders' && r.method() === 'POST') orderPosts.push(r.url());
  });
  const ordered = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/v1/orders');
  await page.locator('#paySecurelyBtn').click();
  const created = (await (await ordered).json()) as { payment_intent_client_secret: string };
  const modal = page.locator('#azDeclineModal');
  await expect(modal).toBeVisible();
  await expect(modal.locator('#azDeclineTitle')).toHaveText(copyString('en', 'parent.pay.decline_title'));
  await expect(modal).toContainText(copyString('en', 'parent.pay.decline_tips'));
  await expect(modal).not.toContainText(/whatsapp/i);
  await expect(page.locator('#declineRetryExpressBtn')).toBeFocused();
  await axe(page);
  await page.screenshot({ path: `${SHOTS}/decline-en-1440.png` });
  // the trap: Tab from the last control comes back inside the panel
  for (let i = 0; i < 6; i += 1) await page.keyboard.press('Tab');
  expect(await page.evaluate(() => document.activeElement?.closest('#azDeclineModal') !== null)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(modal).toHaveCount(0);
  await expect(page.locator('#paySecurelyBtn')).toBeFocused();

  // a third decline (the same order again: M-Q decline x N stays one order)
  await page.locator('#paySecurelyBtn').click();
  await expect(modal).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(modal).toHaveCount(0);
  // again, then "Use another card": the fields are cleared and the next card pays. R4c H-1 / M-21: every retry confirms the SAME order's
  // PaymentIntent — one POST /orders for the whole attempt, so a retry can never open a second charge
  await page.locator('#paySecurelyBtn').click();
  await expect(modal).toBeVisible();
  await page.locator('#declineUseOtherCardBtn').click();
  await expect(modal).toHaveCount(0);
  await expect(page.locator('#cardNumberInput')).toHaveValue('');
  await fillCard(page, '4242 4242 4242 4242');
  await page.locator('#paySecurelyBtn').click();
  await expect(page.locator('#checkoutSettling')).toBeVisible();
  expect(orderPosts).toHaveLength(1);
  await settlePaid(created.payment_intent_client_secret);
  await expect(page.locator('#orderPaidPanel')).toBeVisible({ timeout: 30_000 });
});

/** The parent's own browser (another device): pay. under its own CSP; no app. session in it. */
async function parentPays(browser: Browser, shareUrl: string): Promise<void> {
  const context: BrowserContext = await browser.newContext({
    extraHTTPHeaders: { 'cf-connecting-ip': '10.77.0.1', 'x-test-ip-country': 'AZ' },
  });
  const parent = await context.newPage();
  const csp: string[] = [];
  parent.on('console', (m) => {
    if (/Content Security Policy/i.test(m.text())) csp.push(m.text());
  });
  await parent.goto(shareUrl);
  await expect(parent.locator('#pay-checkout-waiver-service_scope')).toBeVisible({ timeout: 15_000 });
  await parent.locator('#pay-checkout-waiver-service_scope').check();
  await parent.locator('#pay-checkout-waiver-immediate_delivery').check();
  await parent.locator('#payCardNumber').fill('4242 4242 4242 4242');
  await parent.locator('#payCardExp').fill('12 / 34');
  await parent.locator('#payCardCvc').fill('123');
  const checkout = parent.waitForResponse((r) => new URL(r.url()).pathname === '/api/v1/pay/checkout');
  await parent.locator('[data-cta="primary"]').click();
  const answer = await checkout;
  expect(answer.status()).toBe(200);
  await settlePaid(
    String(((await answer.json()) as Record<string, unknown>)['payment_intent_client_secret']),
  );
  await expect(parent.getByRole('heading', { level: 1 })).toBeFocused({ timeout: 15_000 });
  expect(csp, 'CSP reports on pay.').toEqual([]);
  expect(await context.cookies(originUrl('app', '/')), 'no app. cookie in the parent browser').toEqual([]);
  await context.close();
}

for (const [locale, width] of [
  ['en', 1440],
  ['az', 390],
] as const) {
  test(`parent pays ${locale} @ ${String(width)}: link minted, copy / Telegram share / TTL, the parent pays on pay., the panel turns paid`, async ({
    page,
    browser,
    axe,
    expectHttpError,
  }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width, height: 900 });
    await signIn(page, seedStudent(), locale);
    await toCheckout(page, locale, 2, expectHttpError);
    // R4c M-18: selecting the parent path mints nothing; the explicit action does
    const mintCalls: string[] = [];
    page.on('request', (r) => {
      if (new URL(r.url()).pathname === '/api/v1/orders/parent-link') mintCalls.push(r.method());
    });
    await page.locator('#payerParentBtn').click();
    await expect(page.locator('#payerParentBtn')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#createParentLinkBtn')).toBeVisible();
    expect(mintCalls).toEqual([]);
    const minted = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/v1/orders/parent-link');
    await page.locator('#createParentLinkBtn').click();
    const link = (await (await minted).json()) as { share_url: string; order_id: string };
    expect(link.share_url).toMatch(
      new RegExp(`^http://${HOST.pay.replaceAll('.', '\\.')}:\\d+/p/#[A-Za-z0-9_-]{43}$`),
    );
    await expect(page.locator('#parentLinkDisplay')).toHaveText(link.share_url);
    await expect(page.locator('#parentLinkTtl')).toHaveText(/^⏱ (23|24):\d{2}:\d{2}$/);
    const telegram = await page.locator('#shareParentTelegram').getAttribute('href');
    expect(telegram).toBe(
      `https://t.me/share/url?url=${encodeURIComponent(link.share_url)}&text=${encodeURIComponent(`Prometheus: ${link.share_url}`)}`,
    );
    await expect(page.locator('#viewCheckout')).not.toContainText(/whatsapp/i);
    // R4c H-2: Parent -> Pay Myself -> Parent shows the same link, without a second request (and without a crash)
    await page.locator('#payerSelfBtn').click();
    await expect(page.locator('#paySecurelyBtn')).toBeVisible();
    await page.locator('#payerParentBtn').click();
    await expect(page.locator('#parentLinkDisplay')).toHaveText(link.share_url);
    expect(mintCalls).toEqual(['POST']);
    // no Pay Myself Ember on this path: zero or one
    await expectLayout(page);
    await axe(page);
    await page.screenshot({ path: `${SHOTS}/parent-${locale}-${String(width)}.png`, fullPage: true });

    await parentPays(browser, link.share_url);
    await expect(page.locator('#orderPaidPanel')).toBeVisible({ timeout: 45_000 });
    await expectLayout(page);
    await axe(page);
  });
}

test('the 9:16 story: modal from real counts, a 1080x1920 PNG drawn client-side, Escape closes', async ({
  page,
  axe,
}) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, seedStudent(), 'en');
  await page.locator('#openStoryModalBtn').click();
  const modal = page.locator('#storyModal');
  await expect(modal).toBeVisible();
  await expect(page.locator('#storyCardHeadline')).toHaveText(
    /^\d+ European (Universities Eligible Now|universit(y|ies) matched) ✓$/,
  );
  await expect(page.locator('.story-season-chip')).toHaveText(/^\d{4}-(FALL|SPRING)$/);
  await axe(page);
  const download = page.waitForEvent('download');
  await page.locator('#downloadStoryPngBtn').click();
  const file = await download;
  mkdirSync(KEEP, { recursive: true });
  const target = join(KEEP, 'app-story-sample-en.png');
  await file.saveAs(target);
  const size = await page.evaluate(
    async (bytes: number[]) => {
      const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: 'image/png' }));
      return [bitmap.width, bitmap.height];
    },
    [...readFileSync(target)],
  );
  expect(size).toEqual([1080, 1920]);
  await page.screenshot({ path: `${SHOTS}/story-en-1440.png` });
  await page.keyboard.press('Escape');
  await expect(modal).toHaveCount(0);
  await expect(page.locator('#openStoryModalBtn')).toBeFocused();
});

// ---- ENG-T7 M-Q close-out (R4c H-1 / R-1 / M-22, builder M-Q items 1-4) -------------------------------------------------------------
async function paySelf(
  page: Page,
  card = '4242 4242 4242 4242',
): Promise<{ order_ref: string; payment_intent_client_secret: string }> {
  await page.locator(SERVICE_SCOPE).check();
  await page.locator(IMMEDIATE).check();
  await fillCard(page, card);
  const ordered = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/v1/orders');
  await page.locator('#paySecurelyBtn').click();
  return (await (await ordered).json()) as { order_ref: string; payment_intent_client_secret: string };
}

test('M-Q: a reload after PAID restores the paid panel from GET /orders; the paid programmes are never offered again', async ({
  page,
  expectHttpError,
}) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, seedStudent(), 'en');
  await toCheckout(page, 'en', 2, expectHttpError);
  const created = await paySelf(page);
  await settlePaid(created.payment_intent_client_secret);
  await expect(page.locator('#orderPaidPanel')).toBeVisible({ timeout: 30_000 });
  // the tab's memory is gone after a reload: the panel comes back from the server's order list
  await page.reload();
  await expect(page.locator('#orderPaidPanel')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('#paidReceiptSummary')).toContainText(created.order_ref);
  // re-buy: the matches view shows both programmes as purchased and offers no shortlist star for them
  await page.goto(app('/matches'));
  await expect(page.locator('[data-purchase="PURCHASED"]')).toHaveCount(2);
  for (const card of await page
    .locator('.match-card', { has: page.locator('[data-purchase="PURCHASED"]') })
    .all())
    await expect(card.locator('.shortlist-btn')).toHaveCount(0);
});

test('M-Q R-1 (mirror) + link restore: the cart’s link is restored hidden after a reload (Replace mints a new one); the parent pays while the student is on Pay Myself and the paid panel shows', async ({
  page,
  browser,
  expectHttpError,
}) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, seedStudent(), 'en');
  await toCheckout(page, 'en', 2, expectHttpError);
  await page.locator('#payerParentBtn').click();
  const minted = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/v1/orders/parent-link');
  await page.locator('#createParentLinkBtn').click();
  const first = (await (await minted).json()) as { share_url: string; link_state: string };
  expect(first.link_state).toBe('CREATED');
  // a reload loses the shown token: the view restores the cart's open parent order from GET /orders (payer Parent, link hidden:
  // it exists but its token is never shown again) and offers Replace; nothing is minted on the way
  const mints: string[] = [];
  page.on('request', (r) => {
    if (new URL(r.url()).pathname === '/api/v1/orders/parent-link') mints.push(r.method());
  });
  await page.reload();
  await expect(page.locator('#payerParentBtn')).toHaveAttribute('aria-pressed', 'true', { timeout: 15_000 });
  await expect(page.locator('#parentLinkHidden')).toBeVisible();
  await page.locator('#replaceParentLinkBtn').first().click();
  await expect(page.locator('#parentLinkDisplay')).toHaveText(/\/p\/#[A-Za-z0-9_-]{43}$/);
  const shareUrl = (await page.locator('#parentLinkDisplay').innerText()).trim();
  expect(shareUrl).not.toBe(first.share_url);
  expect(mints).toEqual([]);
  // the student sits on Pay Myself while the parent pays: the view still watches the parent order and shows PAID
  await page.locator('#payerSelfBtn').click();
  await expect(page.locator('#paySecurelyBtn')).toBeVisible();
  await parentPays(browser, shareUrl);
  await expect(page.locator('#orderPaidPanel')).toBeVisible({ timeout: 45_000 });
});

test('M-Q R-1 (main case): a self payment whose outcome the page does not know, then Parent: no link can be created; the bank settles and the paid panel shows', async ({
  page,
  expectHttpError,
}) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, seedStudent(), 'en');
  await toCheckout(page, 'en', 2, expectHttpError);
  const mints: string[] = [];
  page.on('request', (r) => {
    if (new URL(r.url()).pathname === '/api/v1/orders/parent-link') mints.push(r.method());
  });
  // the local stand-in answers Stripe's 3DS2 test card `unconfirmed` (the authentication result never reached the page)
  const created = await paySelf(page, '4000 0000 0000 3220');
  await expect(page.getByText('We couldn’t confirm the payment status')).toBeVisible();
  await page.locator('#payerParentBtn').click();
  await expect(page.locator('#parentLinkBlocked')).toBeVisible();
  await expect(page.locator('#createParentLinkBtn')).toBeDisabled();
  await page.locator('#createParentLinkBtn').click({ force: true });
  // the money did move: the bank settles the first payment while the Parent card is on screen, and the view shows it
  await settlePaid(created.payment_intent_client_secret);
  await expect(page.locator('#orderPaidPanel')).toBeVisible({ timeout: 45_000 });
  expect(mints).toEqual([]);
});

test('M-19 QUOTE_EXPIRED: the expired quote is refused by the real clock check, said as an expiry (not a price change), re-quoted with every confirmation asked again; no order, nothing confirmed', async ({
  page,
  expectHttpError,
}) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, seedStudent(), 'en');
  // every quote the page is given (the matches view quotes the shortlist, the checkout quotes it again on mount): the one to expire is
  // the LAST, the quote the checkout holds when Pay is pressed
  const quotes: string[] = [];
  page.on('response', async (r) => {
    if (new URL(r.url()).pathname === '/api/v1/cart/quote' && r.status() === 201)
      quotes.push(((await r.json()) as { quote_id: string }).quote_id);
  });
  await toCheckout(page, 'en', 2, expectHttpError);
  await expect(page.locator('#paySecurelyBtn')).toBeVisible();
  await page.waitForLoadState('networkidle');
  const quote = { quote_id: quotes.at(-1) ?? '' };
  expect(quote.quote_id).not.toBe('');
  const orders: number[] = [];
  page.on('response', (r) => {
    if (new URL(r.url()).pathname === '/api/v1/orders' && r.request().method() === 'POST')
      orders.push(r.status());
  });
  const requoted = page.waitForResponse(
    (r) => new URL(r.url()).pathname === '/api/v1/cart/quote' && r.status() === 201,
  );
  expectHttpError(409, '/api/v1/orders');
  await page.locator(SERVICE_SCOPE).check();
  await page.locator(IMMEDIATE).check();
  await fillCard(page, '4242 4242 4242 4242');
  // the core's LOCAL-only dev route moves THIS quote's expiry into the past (a426761); the checkout's own clock check refuses it. Expired
  // right before Pay: the route sets the epoch, which the settlement-audit sweep purges (expires_at < now() - 1 h; UPSTREAM to builder)
  const expired = await api('POST', `/api/v1/dev/quotes/${quote.quote_id}/expire`, {});
  expect(expired.status).toBe(200);
  await page.locator('#paySecurelyBtn').click();
  const fresh = (await (await requoted).json()) as { quote_id: string };
  expect(fresh.quote_id).not.toBe(quote.quote_id);
  // said as an expiry, never as a price change, and never paid silently: every confirmation is asked again
  await expect(
    page.getByText('Your quote expired, so the figures were refreshed.', { exact: false }).first(),
  ).toBeVisible();
  await expect(page.getByText('The price of your shortlist has changed.', { exact: false })).toHaveCount(0);
  await expect(page.locator(SERVICE_SCOPE)).not.toBeChecked();
  await expect(page.locator(IMMEDIATE)).not.toBeChecked();
  expect(orders).toEqual([409]);
  await expect(page.locator('#orderPaidPanel')).toHaveCount(0);
});

test('M-R unknown create outcome: "being confirmed", the SAME order asked again, its secret arrives, one confirm, one order, one PaymentIntent, paid', async ({
  page,
  expectHttpError,
}) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, seedStudent(), 'en');
  await toCheckout(page, 'en', 2, expectHttpError);
  // the stripe-fake's next creates get no useful answer (LOCAL-only dev route, f011dcf): the create and the asks of one Pay
  const scripted = await api('POST', '/api/v1/dev/stripe/fail-next-creates', {
    body: { count: 5, kind: 'unknown' },
  });
  expect(scripted.status).toBe(200);
  const orders: string[] = [];
  const secrets = new Set<string>();
  const sessions: string[] = [];
  page.on('response', async (r) => {
    const path = new URL(r.url()).pathname;
    if (r.request().method() !== 'POST') return;
    if (path === '/api/v1/orders') orders.push(String(((await r.json()) as { order_id: string }).order_id));
    const m = /^\/api\/v1\/orders\/([^/]+)\/payment-session$/.exec(path);
    if (m !== null && r.ok()) {
      sessions.push(m[1] ?? '');
      const secret = ((await r.json()) as { payment_intent_client_secret: string | null })
        .payment_intent_client_secret;
      if (secret !== null) secrets.add(secret);
    }
  });
  await page.locator(SERVICE_SCOPE).check();
  await page.locator(IMMEDIATE).check();
  await fillCard(page, '4242 4242 4242 4242');
  await page.locator('#paySecurelyBtn').click();
  await expect(page.getByText('Your payment is being confirmed').first()).toBeVisible({ timeout: 30_000 });
  // the next Pay asks the SAME order again until its secret arrives (the server retries the same create key meanwhile)
  for (let i = 0; i < 6 && secrets.size === 0; i += 1) {
    await page.locator('#paySecurelyBtn').click();
    await page.waitForTimeout(4000);
  }
  expect(secrets.size).toBe(1);
  expect(orders).toHaveLength(1);
  expect(new Set(sessions)).toEqual(new Set(orders));
  await settlePaid([...secrets][0] ?? '');
  await expect(page.locator('#orderPaidPanel')).toBeVisible({ timeout: 45_000 });
});

test('M-R definite refusal of the create: the order is closed by the server and shown "not completed"; nothing retries it into a new order', async ({
  page,
  expectHttpError,
}) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, seedStudent(), 'en');
  await toCheckout(page, 'en', 2, expectHttpError);
  const scripted = await api('POST', '/api/v1/dev/stripe/fail-next-creates', {
    body: { count: 1, kind: 'refused' },
  });
  expect(scripted.status).toBe(200);
  const orders: number[] = [];
  page.on('response', (r) => {
    if (new URL(r.url()).pathname === '/api/v1/orders' && r.request().method() === 'POST')
      orders.push(r.status());
  });
  expectHttpError(503, '/api/v1/orders');
  await page.locator(SERVICE_SCOPE).check();
  await page.locator(IMMEDIATE).check();
  await fillCard(page, '4242 4242 4242 4242');
  await page.locator('#paySecurelyBtn').click();
  await expect(page.getByText('The payment was not completed').first()).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(5000);
  expect(orders).toEqual([503]);
  await expect(page.locator('#orderPaidPanel')).toHaveCount(0);
});

const MOCKUP_AVAILABLE = VAULT !== undefined && existsSync(join(VAULT, 'mockup', 'dashboard.html'));
const MOCKUP_PORT = 7197;
const BANDS = [
  ['view-header', '#viewCheckout .view-header'],
  ['items', '#viewCheckout .checkout-items-card'],
  ['payer', '#viewCheckout .payer-prompt-block'],
  ['ledger', '#checkoutFeeLedger'],
  ['vat', '#checkoutVatBlock'],
  ['consents', '#checkoutLegalStack'],
  ['payment', '#viewCheckout .payment-exec-card'],
] as const;

async function bands(page: Page, list: readonly (readonly [string, string])[]) {
  const out: Record<string, { y: number; height: number } | null> = {};
  for (const [name, selector] of list) {
    const box = await unionBox(page, [selector]);
    out[name] = box === null ? null : { y: Math.round(box.y), height: Math.round(box.height) };
  }
  return out;
}

test.describe('checkout vs founder mockup', () => {
  test.skip(!MOCKUP_AVAILABLE, 'needs PROMETHEUS_VAULT_DIR (the vault holds mockup/)');
  let server: Awaited<ReturnType<typeof serveMockup>> | undefined;
  test.beforeAll(async () => {
    mkdirSync(OUT, { recursive: true });
    server = await serveMockup(MOCKUP_PORT, FONT_ASSETS, [
      ['/mockup/', join(VAULT ?? '', 'mockup')],
      ['/brand/', join(VAULT ?? '', 'brand')],
    ]);
  });
  test.afterAll(async () => {
    await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
  });

  for (const width of [1440, 390] as const) {
    test(`checkout @ ${String(width)}: bands, pixel diff, payer switch, decline + story modals`, async ({
      page,
      browser,
      expectHttpError,
    }) => {
      test.setTimeout(180_000);
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      // the mockup's sample shortlist holds three programs
      await signIn(page, seedStudent(), 'en');
      await toCheckout(page, 'en', 3, expectHttpError);
      await page.evaluate(() => {
        document.getElementById('centerCanvas')?.scrollTo(0, 0);
        window.scrollTo(0, 0);
      });
      await settle(page);

      const mock = await mockupPage(browser, width, `http://127.0.0.1:${String(MOCKUP_PORT)}/__fonts.css`);
      await mock.emulateMedia({ reducedMotion: 'reduce' });
      await mock.goto(`http://127.0.0.1:${String(MOCKUP_PORT)}/mockup/dashboard.html`);
      await mock.evaluate(() => document.getElementById('navCheckout')?.click());
      await settle(mock);

      const summary: Record<string, unknown> = { width };
      summary['build'] = await bands(page, BANDS);
      summary['mockup'] = await bands(mock, BANDS);
      const shot = async (name: string): Promise<void> => {
        const files = {
          build: `app-checkout-${name}-${String(width)}-build.png`,
          mockup: `app-checkout-${name}-${String(width)}-mockup.png`,
        };
        const [a, b] = [
          await page.screenshot({ path: join(OUT, files.build) }),
          await mock.screenshot({ path: join(OUT, files.mockup) }),
        ];
        summary[`diff-${name}`] = await pixelDiff(browser, a, b);
        keep('app', files.build, files.mockup);
      };
      await shot('view');

      // interaction parity: the payer switch shows path B and hides path A in both
      const payer = async (p: Page) => {
        await p.locator('#payerParentBtn').click();
        const state = {
          pressed: await p.locator('#payerParentBtn').getAttribute('aria-pressed'),
          pathA: await p.locator('#checkoutPathA').isVisible(),
          pathB: await p.locator('#checkoutPathB').isVisible(),
        };
        await p.locator('#payerSelfBtn').click();
        return state;
      };
      // R4c M-18: the switch alone mints nothing (the parent link is an explicit action)
      summary['payer'] = { build: await payer(page), mockup: await payer(mock) };

      // the decline modal: the build's opens on a real decline, the mockup's on its QA link
      await page.locator(SERVICE_SCOPE).check();
      await page.locator(IMMEDIATE).check();
      await fillCard(page, '4000 0000 0000 0002');
      await page.locator('#paySecurelyBtn').click();
      await expect(page.locator('#azDeclineModal')).toBeVisible();
      await mock.evaluate(() => document.getElementById('simulateAzDeclineBtn')?.click());
      await settle(page);
      await settle(mock);
      const DECLINE = [['decline-panel', '#azDeclineModal .modal-panel']] as const;
      summary['decline'] = { build: await bands(page, DECLINE), mockup: await bands(mock, DECLINE) };
      await shot('decline');
      await page.keyboard.press('Escape');
      await mock.evaluate(() => {
        const modal = document.getElementById('azDeclineModal');
        if (modal !== null) modal.hidden = true;
      });

      // the story modal (opened from Matches in both)
      await page.goto(app('/'));
      await page.locator('#openStoryModalBtn').click();
      await mock.evaluate(() => {
        document.querySelector<HTMLElement>('[data-nav="matches"]')?.click();
        document.getElementById('openStoryModalBtn')?.click();
      });
      await expect(page.locator('#storyModal')).toBeVisible();
      await settle(page);
      await settle(mock);
      const STORY = [
        ['story-panel', '#storyModal .modal-panel'],
        ['story-card', '#storyCardVisual'],
      ] as const;
      summary['story'] = { build: await bands(page, STORY), mockup: await bands(mock, STORY) };
      await shot('story');

      const file = `app-checkout-${String(width)}-summary.json`;
      writeFileSync(join(OUT, file), `${JSON.stringify(summary, null, 2)}\n`);
      keep('app', file);
      await mock.context().close();

      const build = summary['build'] as Record<string, unknown>;
      const mockup = summary['mockup'] as Record<string, unknown>;
      for (const band of ['view-header', 'items', 'payer', 'ledger', 'consents', 'payment'])
        expect(build[band] === null, `${band} presence`).toBe(mockup[band] === null);
      const p = summary['payer'] as { build: unknown; mockup: unknown };
      expect(p.build).toEqual(p.mockup);
    });
  }
});
