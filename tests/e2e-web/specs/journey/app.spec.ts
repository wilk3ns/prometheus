// ENG-T7 M-B1: the student app's sign-in, Profile Gate, portal shell and Settings through the REAL local stack: the Caddy edge serving the
// local-adapter build of apps/web-app on app.prometheusedu.localhost, a real apps/core on a scratch database, Mailpit for the e-mail code,
// the mock-oidc service for Google / Apple. Every test runs under the ADR-S-T7-16 auto-guard (console errors, page errors, CSP violations,
// off-origin requests, client storage incl. after unload) with `appSession`: the ONE cookie the origin may hold is ADR-S-T7-07's
// `__Host-prom_rt` (HttpOnly, Secure, Strict, Path=/, host-only), checked attribute by attribute; nothing else, no storage at all.
// Per locale x width: sign-in by e-mail code, the gate (consent boxes unticked when they appear and again after a language switch, the
// <18 notice, COPY-U1 text verbatim), the portal, a reload that stays signed in (cookie only), Settings; axe on every screen state; no
// horizontal overflow; at most one Ember CTA per viewport; the gate keyboard-only. Plus: EU-27 stop, Google and Apple through mock-oidc,
// cross-tab sign-out, the pending-deletion banner and its one-tap cancel, and the dashboard shell next to the founder mockup.
//   needs: playwright.journey.config.ts header (edge up with EDGE_WEB_APP_DIST, core with the edge origins), JOURNEY_PG_DATABASE.
import { copyString, type CopyKey } from '@prometheus/copy/strings';
import type { Browser, BrowserContext, Page, Request } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HOST, originUrl } from '../../support/edge.ts';
import { expect, test } from '../../support/guard.ts';
import { countPrimaryCtasPerViewport, overflowX } from '../../support/layout.ts';
import {
  OUT,
  keep,
  mockupPage,
  pixelDiff,
  serveMockup,
  settle,
  unionBox,
} from '../../support/mockup-compare.ts';

type Locale = 'az' | 'ru' | 'en';
const LOCALES: readonly Locale[] = ['az', 'ru', 'en'];
const WIDTHS = [390, 768, 1440] as const;
const MAILPIT = process.env['MAILPIT_HTTP_URL'] ?? 'http://localhost:8025';
const MOCK_OIDC = process.env['MOCK_OIDC_URL'] ?? 'http://localhost:8090';
const SCRATCH_DB = process.env['JOURNEY_PG_DATABASE'];
const VAULT = process.env['PROMETHEUS_VAULT_DIR'];
const SHOTS = 'test-results/app-journey';
const HERE = import.meta.dirname;
// the self-hosted faces the mockup's Google Fonts request is answered with (the same ui-tokens woff2 files, in the public build's naming)
const FONT_ASSETS = join(HERE, '../../../../apps/web-public/dist/client/_astro');
const CLIENT_IDS = { GOOGLE: 'prometheus-local-google-client', APPLE: 'app.prometheus.local' } as const;

/** The gate's own labels (apps/web-app/src/copy.ts) the journey drives by; regulated text is asserted from COPY-U1 itself. */
const GATE = {
  en: { finish: 'Open my portal', consent: 'Before we start' },
  az: { finish: 'Portalımı aç', consent: 'Başlamazdan əvvəl' },
  ru: { finish: 'Открыть мой портал', consent: 'Перед началом' },
} as const;
const SETTINGS_TITLE = { en: 'Settings', az: 'Ayarlar', ru: 'Настройки' } as const;

test.use({ appSession: HOST.app });

/** A fresh client address per test (the edge forwards `cf-connecting-ip`): the sign-in limits never couple two tests or runs. */
test.beforeEach(async ({ context }) => {
  const octet = (): string => String(1 + Math.floor(Math.random() * 254));
  await context.setExtraHTTPHeaders({ 'cf-connecting-ip': `10.${octet()}.${octet()}.${octet()}` });
});

const app = (path: string): string => originUrl('app', path);
const journeyEmail = (): string => `journey.${randomUUID().slice(0, 12)}@example.test`;
const text = (locale: Locale, key: CopyKey): string => copyString(locale, key);

/** Records every consent box as it is inserted, with its state at that moment (independent of any later interaction). */
async function watchConsentInsertions(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const seen: { id: string; checked: boolean }[] = [];
    (window as unknown as { __consentInserted: typeof seen }).__consentInserted = seen;
    const known = new WeakSet<Element>();
    new MutationObserver(() => {
      for (const input of document.querySelectorAll<HTMLInputElement>('input[data-consent]')) {
        if (known.has(input)) continue;
        known.add(input);
        seen.push({ id: input.id, checked: input.checked });
      }
    }).observe(document, { childList: true, subtree: true });
  });
}
const consentInsertions = (page: Page): Promise<{ id: string; checked: boolean }[]> =>
  page.evaluate(
    () => (window as unknown as { __consentInserted: { id: string; checked: boolean }[] }).__consentInserted,
  );

async function otpFor(email: string): Promise<string> {
  for (let i = 0; i < 100; i += 1) {
    const found = (await (
      await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:"${email}"`)}`)
    ).json()) as { messages: { Subject: string }[] };
    const otp = found.messages.map((m) => /(\d{6})/.exec(m.Subject)?.[1]).find((x) => x !== undefined);
    if (otp !== undefined) return otp;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`no sign-in code for ${email} in Mailpit`);
}

/** Waits until every finite animation has finished (the card's 220 ms entrance would otherwise be measured half-faded by axe). */
async function quiet(page: Page): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForFunction(() =>
    document
      .getAnimations()
      .every((a) => a.playState !== 'running' || a.effect?.getComputedTiming().iterations === Infinity),
  );
}

async function expectLayout(page: Page, maxEmber: number): Promise<void> {
  await quiet(page);
  expect(await overflowX(page), 'horizontal overflow').toBeLessThanOrEqual(0);
  const perViewport = await countPrimaryCtasPerViewport(page);
  expect(
    Math.max(...perViewport),
    `Ember CTAs per viewport ${JSON.stringify(perViewport)}`,
  ).toBeLessThanOrEqual(maxEmber);
}

/** Sign-in by e-mail code through Mailpit; the page ends on the gate (a new account). */
async function signInByEmail(page: Page, email: string, keyboard = false): Promise<void> {
  const field = page.locator('#signInEmail');
  await field.fill(email);
  if (keyboard) await field.press('Enter');
  else await page.locator('.pm-email-form button[type="submit"]').click();
  const code = page.locator('#signInCode');
  await expect(code).toBeVisible();
  await code.fill(await otpFor(email));
  if (keyboard) await code.press('Enter');
  else await page.locator('.pm-email-form button[type="submit"]').click();
  await expect(page).toHaveURL(app('/welcome'));
}

interface GateAnswers {
  readonly dob: string;
  readonly residence: string;
  readonly minor: boolean;
}

/** Steps 1 and 2 of the gate by keyboard only (Tab order, Enter submits). */
async function gateToConsents(page: Page, answers: GateAnswers, locale: Locale): Promise<void> {
  await page.locator('#gateName').focus();
  await page.keyboard.type('Aysel Mammadova');
  await page.keyboard.press('Tab');
  await page.locator('#gateDob').fill(answers.dob);
  if (answers.minor) await expect(page.getByText(text(locale, 'auth.signup.minor_notice'))).toBeVisible();
  await page.locator('#gateDob').press('Enter');
  await page.locator('#gateCitizenship').selectOption('AZ');
  await page.locator('#gateResidence').selectOption(answers.residence);
  // a select keeps Enter for itself: Tab moves on to "Continue", the next stop in document order
  await page.locator('#gateResidence').focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
}

/** Step 3: ticks the two required boxes by keyboard (Space) and finishes; lands in the portal. */
async function finishGate(page: Page, locale: Locale): Promise<void> {
  // the step heading takes focus when the step opens (screen readers hear the new step first): wait for it, then move on by keyboard
  await expect(page.locator('#gateTitle')).toHaveText(GATE[locale].consent);
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  for (const id of ['#gateConsentTerms', '#gateConsentNonEu']) {
    await page.locator(id).focus();
    await page.keyboard.press('Space');
  }
  await page.getByRole('button', { name: GATE[locale].finish }).focus();
  await page.keyboard.press('Enter');
  // T7 M-B2: a new profile goes on to the Stage 1 intake; the portal is one step away
  await expect(page).toHaveURL(app('/intake'));
  await expect(page.locator('.pm-call')).toBeVisible();
  await page.goto(app('/'));
  await expect(page.locator('.left-rail .student-name')).toHaveText('Aysel Mammadova');
}

for (const locale of LOCALES) {
  for (const width of WIDTHS) {
    // az and en take the <18 path, ru the adult one
    const minor = locale !== 'ru';
    test(`${locale} @ ${String(width)}: e-mail code sign-in, gate, portal, reload, Settings`, async ({
      page,
      axe,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await watchConsentInsertions(page);
      const email = journeyEmail();

      await page.goto(app(`/sign-in?lang=${locale}`));
      await expect(page.locator('html')).toHaveAttribute('lang', locale);
      await expect(page.locator('#signInTitle')).toBeVisible();
      await expectLayout(page, 0);
      await quiet(page);
      await axe(page);
      await page.screenshot({ path: `${SHOTS}/signin-${locale}-${String(width)}.png`, fullPage: true });

      await signInByEmail(page, email, width === 390);
      await expect(page.locator('#gateTitle')).toBeFocused();
      await quiet(page);
      await axe(page);
      await gateToConsents(
        page,
        { dob: minor ? '2010-03-04' : '2000-01-01', residence: 'AZ', minor },
        locale,
      );

      // step 3: verbatim COPY-U1 in the shown language, every box unticked as it appears; WhatsApp never offered
      await expect(page.getByRole('heading', { name: GATE[locale].consent })).toBeVisible();
      for (const key of [
        'auth.signup.terms',
        'auth.signup.non_eu_confirm',
        'auth.consent.marketing_telegram',
        'auth.consent.marketing_email',
      ] as const)
        await expect(page.getByText(text(locale, key), { exact: true })).toBeVisible();
      await expect(page.getByText(text(locale, 'auth.consent.marketing_whatsapp'))).toHaveCount(0);
      if (minor) await expect(page.getByText(text(locale, 'auth.signup.minor_notice'))).toBeVisible();
      expect((await consentInsertions(page)).filter((c) => c.checked)).toEqual([]);
      expect(await consentInsertions(page)).toHaveLength(4);
      await expectLayout(page, 1);
      await quiet(page);
      await axe(page);
      await page.screenshot({ path: `${SHOTS}/gate-${locale}-${String(width)}.png`, fullPage: true });

      // a language switch re-binds the texts: the boxes come back unticked even after one was ticked
      await page.locator('#gateConsentTerms').check();
      const other: Locale = locale === 'en' ? 'az' : 'en';
      await page.locator(`.pm-mode-tabs [lang="${other}"]`).click();
      await expect(page.getByText(text(other, 'auth.signup.terms'), { exact: true })).toBeVisible();
      await expect(page.locator('input[data-consent]:checked')).toHaveCount(0);
      expect((await consentInsertions(page)).filter((c) => c.checked)).toEqual([]);
      await page.locator(`.pm-mode-tabs [lang="${locale}"]`).click();

      await finishGate(page, locale);
      await expect(page.locator('html')).toHaveAttribute('lang', locale);
      await expectLayout(page, 0);
      await quiet(page);
      await axe(page);
      await page.screenshot({ path: `${SHOTS}/portal-${locale}-${String(width)}.png`, fullPage: true });

      // reload: still signed in, from the HttpOnly cookie alone (no storage exists to restore anything from)
      await page.reload();
      await expect(page.locator('.left-rail .student-name')).toHaveText('Aysel Mammadova');
      expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);

      // Settings: the analytics switch (COPY-U1 label) round-trips through the server
      if (width <= 820) {
        await page.locator('.mobile-topbar .icon-btn-dark').click();
        await expect(page.locator('.rail-mobile-close')).toBeFocused();
      }
      await page.locator('.left-rail a[data-nav="settings"]').click();
      await expect(page.getByRole('heading', { name: SETTINGS_TITLE[locale] })).toBeVisible();
      const analytics = page.getByRole('switch', {
        name: text(locale, 'account.privacy.analytics_toggle_label'),
      });
      await expect(analytics).toHaveAttribute('aria-checked', 'true');
      await analytics.click();
      await expect(analytics).toHaveAttribute('aria-checked', 'false');
      await page.reload();
      await expect(
        page.getByRole('switch', { name: text(locale, 'account.privacy.analytics_toggle_label') }),
      ).toHaveAttribute('aria-checked', 'false');
      await expect(page.locator('.settings-session-list .settings-current-tag')).toHaveCount(1);
      await expectLayout(page, 0);
      await quiet(page);
      await axe(page);
      await page.screenshot({ path: `${SHOTS}/settings-${locale}-${String(width)}.png`, fullPage: true });
    });
  }
}

/** One `/public/price-quote` answer, as far as the landing slots read it. */
interface LandingQuote {
  readonly tier1_kind: string;
  readonly campaign: { readonly label_key: string; readonly percent: number } | null;
  readonly lines: readonly { readonly pricing_tier: string; readonly unit_price_eur_cents: number }[];
  readonly list_subtotal_eur_cents: number;
  readonly tier1_discount_eur_cents: number;
  readonly gross_eur_cents: number;
}

/** `4500` -> `€45`, `15050` -> `€150.50`: the landing's notation, written out here independently of the page's code. */
const eurText = (cents: number): string =>
  cents % 100 === 0 ? `€${String(cents / 100)}` : `€${(cents / 100).toFixed(2)}`;

/** The landing as the server prices it right now: the three carts the page asks for, captured as the page receives them. */
async function landingWithQuotes(page: Page, path = '/en/'): Promise<Record<string, LandingQuote>> {
  const quotes: Record<string, LandingQuote> = {};
  const asked: Promise<void>[] = [];
  page.on('response', (r) => {
    const url = new URL(r.url());
    if (url.pathname === '/api/v1/public/price-quote')
      asked.push(
        r.json().then((body: unknown) => {
          quotes[url.searchParams.get('tiers') ?? ''] = body as LandingQuote;
        }),
      );
  });
  await page.goto(originUrl('public', path));
  await expect(page.locator('[data-price]')).toHaveCount(7);
  await expect.poll(() => Object.keys(quotes).length).toBe(3);
  await Promise.all(asked);
  return quotes;
}

/** The server's offer of a cart: a campaign is applied iff `campaign !== null` (ADR-S-T7-23b). */
const offerOfQuote = (q: LandingQuote): 'beta' | 'sale' | 'none' =>
  q.campaign === null ? 'none' : q.campaign.label_key === 'campaign.sale' ? 'sale' : 'beta';

test('landing price slots come from GET /public/price-quote through the apex edge (same origin, three carts): every figure is the server quote, whatever the database has sold', async ({
  page,
}) => {
  const quotes = await landingWithQuotes(page);
  expect(Object.keys(quotes).sort()).toEqual(['T1,T2,T3', 'T2,T2', 'T2,T2,T3']);
  const units = quotes['T1,T2,T3'] as LandingQuote;
  const bundle = quotes['T2,T2,T3'] as LandingQuote;
  const pair = quotes['T2,T2'] as LandingQuote;
  const unit = (q: LandingQuote, tier: string) =>
    q.lines.find((l) => l.pricing_tier === tier)?.unit_price_eur_cents ?? -1;
  const offers = [offerOfQuote(units), offerOfQuote(bundle), offerOfQuote(pair)];
  const beta = offers.every((o) => o === 'beta');
  const sale = offers.every((o) => o === 'sale');
  const smartBundle = bundle.tier1_kind === 'BUNDLE_10' && offers.every((o) => o === 'none');
  const figures = await page
    .locator('[data-price]')
    .evaluateAll((all) =>
      all.map((el) => [el.getAttribute('data-price'), el.textContent, el.getAttribute('data-price-source')]),
    );
  if (beta || sale || smartBundle) {
    // an offer the page can word: every figure is rewritten from the server's answer, all at once
    expect(Object.fromEntries(figures.map(([slot, text]) => [slot, text]))).toEqual({
      'unit:T1': eurText(unit(units, 'T1')),
      'range:T1:T2': `${eurText(unit(units, 'T1'))}–${eurText(unit(units, 'T2'))}`,
      'bundle:gross': eurText(bundle.gross_eur_cents),
      'bundle:line:T3': eurText(unit(bundle, 'T3')),
      'pair:list': eurText(pair.list_subtotal_eur_cents),
      'bundle:discount': `−${eurText(bundle.tier1_discount_eur_cents)}`,
      'unit:T3': eurText(unit(units, 'T3')),
    });
    await expect(page.locator('[data-price][data-price-source="server"]')).toHaveCount(7);
    await expect(page.locator('[data-offer][data-price-source="server"]')).toHaveCount(7);
    await expect(page.locator('[data-offer="c2Title"]')).toHaveText(
      beta ? 'Founding Beta' : sale ? copyString('en', 'campaign.sale') : 'Smart Bundle',
    );
    // the campaign card (COPY-U1) follows the same answer: shown for a campaign, hidden without one
    await expect(page.locator('[data-campaign-card]')).toBeVisible({ visible: bundle.campaign !== null });
  } else {
    // answers that do not agree on one offer: nothing is rewritten, never two catalogues on one page
    await expect(page.locator('[data-price-source="server"]')).toHaveCount(0);
  }
  // GET /api/v1/public/campaign carries no seat count, and none is drawn anywhere on the landing (seats left / places / мест / yer)
  const campaign = await page.request.get(originUrl('public', '/api/v1/public/campaign'));
  expect(campaign.status()).toBe(200);
  const answer = (await campaign.json()) as { campaign: Record<string, unknown> | null };
  // the Founding Beta the quotes applied is the campaign the public route names: never a silently skipped key check
  if (beta) expect(answer.campaign, 'the Founding Beta quotes have a public campaign').not.toBeNull();
  if (answer.campaign !== null)
    expect(Object.keys(answer.campaign).sort()).toEqual([
      'code',
      'ends_at',
      'label_key',
      'percent',
      'seat_limited',
    ]);
  // Unicode-aware (JS `\b` is ASCII-only, so "12 мест" never matched it): a number, then a seat word not continued by another letter
  const SEAT_COUNT =
    /(?<![\p{L}\p{N}])\d+\s*(?:seats?|places?|spots?|мест[аоу]?|yer(?:l[əe]r)?(?:i)?|qalıb)(?![\p{L}])/iu;
  for (const control of ['12 seats', '12 мест', 'Осталось 12 мест', '12 yer qalıb'])
    expect(control).toMatch(SEAT_COUNT);
  expect(await page.locator('body').innerText(), '/en/').not.toMatch(SEAT_COUNT);
  for (const path of ['/', '/ru/', '/az/']) {
    await landingWithQuotes(page, path);
    if (beta || sale || smartBundle)
      await expect(page.locator('[data-price][data-price-source="server"]')).toHaveCount(7);
    expect(await page.locator('body').innerText(), path).not.toMatch(SEAT_COUNT);
  }
});

test('G5: /api/v1/admin/* is unreachable off ops. (404 on the apex, app. and pay. origins of the real edge)', async ({
  page,
}) => {
  for (const origin of ['public', 'app', 'pay'] as const) {
    const answer = await page.request.get(originUrl(origin, '/api/v1/admin/me'));
    expect(answer.status(), origin).toBe(404);
  }
});

test('fresh database (the Founding Beta seats unsold): the landing shows the Founding Beta catalogue figures and wording', async ({
  page,
}) => {
  const quotes = await landingWithQuotes(page);
  test.skip(
    !Object.values(quotes).every((q) => offerOfQuote(q) === 'beta'),
    'needs a scratch database whose 50 Founding Beta seats are not sold yet (the server prices the bundle once they are)',
  );
  // founder decision 2026-12-16: the scratch core prices the Founding Beta catalogue (BETA_PRE_VAT: 45 / 65 / 85 EUR, 30% beta)
  await expect(page.locator('[data-price][data-price-source="server"]')).toHaveCount(7);
  await expect(page.locator('[data-offer][data-price-source="server"]')).toHaveCount(7);
  const figures = await page
    .locator('[data-price]')
    .evaluateAll((all) => all.map((el) => [el.getAttribute('data-price'), el.textContent]));
  expect(Object.fromEntries(figures)).toEqual({
    'unit:T1': '€45',
    'range:T1:T2': '€45–€65',
    'bundle:gross': '€150.50',
    'bundle:line:T3': '€85',
    'pair:list': '€130',
    'bundle:discount': '−€64.50',
    'unit:T3': '€85',
  });
  await expect(page.locator('[data-offer="c2Title"]')).toHaveText('Founding Beta');
  await expect(page.locator('[data-offer="c2R3"]')).toHaveText('Founding Beta −30%');
  // R4a c2 H-2: no figure of another catalogue anywhere in the DOCUMENT (text and the hero's dual-field attributes)
  const html = await page.content();
  for (const stale of ['€49', '€72', '€95', '€215', '€144']) expect(html, stale).not.toContain(stale);
  await expect(page.locator('.control-desc[data-price-source="server"]')).toHaveCount(1);
});

test('EU-27 residence: the polite refusal (COPY-U1), nothing recorded, answers can be changed', async ({
  page,
  axe,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const puts: Request[] = [];
  page.on('request', (r) => {
    if (r.method() === 'PUT') puts.push(r);
  });
  await page.goto(app('/start?lang=en'));
  await expect(page.locator('#signInTitle')).toHaveText('Sign in to save & unlock your call');
  await signInByEmail(page, journeyEmail());
  await gateToConsents(page, { dob: '2000-01-01', residence: 'DE', minor: false }, 'en');
  await expect(page.locator('#gateTitle')).toHaveText(text('en', 'auth.gate.eu27_ineligible_title'));
  await expect(page.getByText(text('en', 'auth.gate.eu27_ineligible_body'))).toBeVisible();
  expect(puts).toEqual([]);
  await quiet(page);
  await axe(page);
  await page.screenshot({ path: `${SHOTS}/gate-eu27-en-1440.png`, fullPage: true });
  await page.getByRole('button', { name: '← Change my answers' }).click();
  await expect(page.locator('#gateResidence')).toBeVisible();
});

for (const [provider, locale] of [
  ['GOOGLE', 'en'],
  ['APPLE', 'ru'],
] as const) {
  test(`${provider} through mock-oidc (local OidcPort), ${locale}`, async ({ page }) => {
    await page.setViewportSize({ width: 768, height: 900 });
    await page.goto(app(`/start?lang=${locale}&intake=chat`));
    await page.locator(provider === 'GOOGLE' ? '.pm-oauth-google' : '.pm-oauth-apple').click();
    const nonce = await page.locator('[data-mock-oidc-nonce]').getAttribute('data-mock-oidc-nonce');
    expect(nonce).toBeTruthy();
    const minted = (await (
      await fetch(`${MOCK_OIDC}/${provider.toLowerCase()}/mint`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          claims: {
            aud: CLIENT_IDS[provider],
            sub: `journey-${randomUUID()}`,
            email: journeyEmail(),
            email_verified: true,
            nonce,
          },
        }),
      })
    ).json()) as { id_token: string };
    await page.locator('#mockOidcToken').fill(minted.id_token);
    await page.locator('.pm-local-oidc button[type="submit"]').click();
    await expect(page).toHaveURL(app('/welcome'));
    await expect(page.locator('#gateTitle')).toBeVisible();
  });
}

test('cross-tab sign-out: signing out in one tab signs the other out', async ({ page, context, axe }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(app('/sign-in?lang=en'));
  await signInByEmail(page, journeyEmail());
  await gateToConsents(page, { dob: '2000-01-01', residence: 'AZ', minor: false }, 'en');
  await finishGate(page, 'en');
  const second = await context.newPage();
  await second.goto(app('/settings'));
  await expect(second.getByRole('heading', { name: 'Settings' })).toBeVisible();
  await page.goto(app('/settings'));
  await page
    .locator('.settings-session-list .settings-row')
    .filter({ has: page.locator('.settings-current-tag') })
    .getByRole('button')
    .click();
  await expect(page).toHaveURL(app('/sign-in'));
  await expect(second).toHaveURL(app('/sign-in'));
  await quiet(second);
  await axe(second);
  await second.close();
});

// R4a H-1: three tabs share the one rotating refresh cookie. A sign-in in one tab must not make the others present a replaced cookie
// (the server would revoke the whole family as theft), and a simultaneous reload of all three must keep every tab signed in.
test('three tabs: a sign-in in one keeps all signed in; reloading all at once keeps them signed in (R4a H-1)', async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const others = [await context.newPage(), await context.newPage()];
  for (const other of others) {
    await other.setViewportSize({ width: 1440, height: 900 });
    await other.goto(app('/sign-in?lang=en'));
    await expect(other.locator('#signInTitle')).toBeVisible();
  }
  await page.goto(app('/sign-in?lang=en'));
  await signInByEmail(page, journeyEmail());
  await gateToConsents(page, { dob: '2000-01-01', residence: 'AZ', minor: false }, 'en');
  await finishGate(page, 'en');
  // the other tabs heard the sign-in, probed, took their own token under the lock and left the sign-in page
  for (const other of others) await expect(other.locator('#signInTitle')).toBeHidden();
  const all = [page, ...others];
  await Promise.all(all.map((tab) => tab.goto(app('/settings'))));
  for (const tab of all) await expect(tab.getByRole('heading', { name: 'Settings' })).toBeVisible();
  await Promise.all(all.map((tab) => tab.reload()));
  for (const tab of all) {
    await expect(tab).toHaveURL(app('/settings'));
    await expect(tab.getByRole('heading', { name: 'Settings' })).toBeVisible();
  }
  for (const other of others) await other.close();
});

// ADR-S-T7-24 item 7: a reload WHILE a refresh rotation is in flight. No browser lock survives a navigation, so the new page presents the
// cookie the aborted request had already rotated; the server-side 10 s single-use grace (apps/core identity/domain/refresh-grace.ts)
// keeps the family alive.
test('reload during a refresh keeps the tab signed in (the server-side grace, ADR-S-T7-24)', async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(app('/sign-in?lang=en'));
  await signInByEmail(page, journeyEmail());
  await gateToConsents(page, { dob: '2000-01-01', residence: 'AZ', minor: false }, 'en');
  await finishGate(page, 'en');
  const others = [await context.newPage(), await context.newPage()];
  const all = [page, ...others];
  // load and reload at once, without waiting for each boot's refresh to settle
  await Promise.all(all.map((tab) => tab.goto(app('/settings'), { waitUntil: 'commit' })));
  await Promise.all(all.map((tab) => tab.reload()));
  for (const tab of all) {
    await expect(tab).toHaveURL(app('/settings'));
    await expect(tab.getByRole('heading', { name: 'Settings' })).toBeVisible();
  }
  for (const other of others) await other.close();
});

// R4a M-5: an open drawer is modal: everything outside it is inert; Escape closes it and returns focus to its opener
test('390: an open drawer makes the rest of the portal inert (R4a M-5)', async ({ page, axe }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto(app('/sign-in?lang=en'));
  await signInByEmail(page, journeyEmail());
  await gateToConsents(page, { dob: '2000-01-01', residence: 'AZ', minor: false }, 'en');
  await finishGate(page, 'en');
  const opener = page.locator('.mobile-topbar .icon-btn-dark').first();
  await opener.click();
  await expect(page.locator('#centerCanvas')).toHaveAttribute('inert', '');
  await expect(page.locator('.mobile-topbar')).toHaveAttribute('inert', '');
  await expect(page.locator('#counselorRail')).toHaveAttribute('inert', '');
  await expect(page.locator('#leftNavRail')).not.toHaveAttribute('inert', '');
  await quiet(page);
  await axe(page);
  await page.keyboard.press('Escape');
  await expect(page.locator('#centerCanvas')).not.toHaveAttribute('inert', '');
  await expect(opener).toBeFocused();
});

test('pending deletion: the COPY-U1 banner on every view, one-tap cancel; deletion confirm dialog', async ({
  page,
  axe,
}) => {
  test.skip(SCRATCH_DB === undefined, 'needs JOURNEY_PG_DATABASE (the scratch database the core runs on)');
  await page.setViewportSize({ width: 1440, height: 900 });
  const email = journeyEmail();
  await page.goto(app('/sign-in?lang=en'));
  await signInByEmail(page, email);
  await gateToConsents(page, { dob: '2000-01-01', residence: 'AZ', minor: false }, 'en');
  await finishGate(page, 'en');
  execFileSync(
    process.execPath,
    ['--import', 'tsx', 'support/scratch-db.ts', SCRATCH_DB ?? '', 'pause-deletion', email],
    {
      stdio: 'pipe',
    },
  );
  await page.reload();
  const banner = page.locator('.deletion-banner');
  await expect(banner).toContainText(text('en', 'account.delete.pending_banner'));
  await page.locator('.left-rail a[data-nav="checkout"]').click();
  await expect(banner).toBeVisible();
  await quiet(page);
  await axe(page);
  await page.screenshot({ path: `${SHOTS}/deletion-banner-en-1440.png`, fullPage: true });
  await banner.getByRole('button', { name: text('en', 'account.delete.cancel_button') }).click();
  await expect(banner).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.deletion-banner')).toHaveCount(0);

  // the confirmation dialog: COPY-U1 text, focus on "Keep", Escape closes and returns focus, nothing deleted
  await page.locator('.left-rail a[data-nav="settings"]').click();
  const open = page.getByRole('button', { name: text('en', 'account.delete.button') });
  await open.click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toContainText(text('en', 'account.delete.confirm'));
  await expect(dialog.getByRole('button', { name: 'Keep my account' })).toBeFocused();
  await quiet(page);
  await axe(page);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(open).toBeFocused();
});

// ---------------------------------------------------------------------------------------------------------------------------------
// The dashboard shell next to the founder mockup (vault mockup/dashboard.html, read-only), Settings view (the one both draw), 1440 + 390.
// ---------------------------------------------------------------------------------------------------------------------------------

const MOCKUP_AVAILABLE = VAULT !== undefined && existsSync(join(VAULT, 'mockup', 'dashboard.html'));
const MOCKUP_PORT = 7194;
/** The shell's bands, by the mockup's own selectors (the build keeps every class name). */
const BANDS: readonly (readonly [string, string])[] = [
  ['mobile-topbar', '.mobile-topbar'],
  ['left-rail', '.left-rail'],
  ['rail-nav', '.rail-nav'],
  ['rail-footer', '.rail-footer'],
  ['view-header', '#viewSettings .view-header'],
  ['settings-card', '#viewSettings .settings-card'],
  ['counselor-rail', '.counselor-rail'],
  ['counselor-head', '.counselor-head'],
  ['counselor-composer', '.counselor-composer'],
];

async function boxes(
  page: Page,
): Promise<Record<string, { x: number; y: number; width: number; height: number } | null>> {
  return page.evaluate((bands) => {
    const out: Record<string, { x: number; y: number; width: number; height: number } | null> = {};
    for (const [name, selector] of bands) {
      const r = document.querySelector(selector)?.getBoundingClientRect();
      out[name] =
        r === undefined || r.width === 0
          ? null
          : {
              x: Math.round(r.x),
              y: Math.round(r.y),
              width: Math.round(r.width),
              height: Math.round(r.height),
            };
    }
    return out;
  }, BANDS);
}

/** The interaction states both shells share: rail collapse (desktop), nav drawer (phone), counselor drawer (tablet), Escape. */
async function interactions(page: Page, width: number): Promise<Record<string, unknown>> {
  const state = (): Promise<Record<string, unknown>> =>
    page.evaluate(() => ({
      collapsed: document.body.classList.contains('rail-collapsed'),
      navOpen: document.body.classList.contains('mobile-nav-open'),
      counselorOpen: document.body.classList.contains('counselor-open'),
      railWidth: Math.round(document.querySelector('.left-rail')?.getBoundingClientRect().width ?? 0),
    }));
  const out: Record<string, unknown> = {};
  if (width > 1180) {
    await page.locator('.rail-collapse-btn').click();
    await page.waitForTimeout(400);
    out['collapse'] = await state();
    await page.locator('.rail-collapse-btn').click();
    await page.waitForTimeout(400);
  } else if (width <= 820) {
    await page.locator('.mobile-topbar .icon-btn-dark').click();
    await page.waitForTimeout(400);
    out['navDrawer'] = await state();
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
    out['afterEscape'] = await state();
  }
  return out;
}

test.describe('dashboard shell vs founder mockup', () => {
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

  async function mockupSettings(
    browser: Browser,
    width: number,
  ): Promise<{ page: Page; context: BrowserContext }> {
    const page = await mockupPage(browser, width, `http://127.0.0.1:${String(MOCKUP_PORT)}/__fonts.css`);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(`http://127.0.0.1:${String(MOCKUP_PORT)}/mockup/dashboard.html`);
    if (width <= 820) {
      await page.locator('#mobileNavOpenBtn').click();
      await page.waitForTimeout(300);
    }
    await page.locator('#navSettings').click();
    await settle(page);
    return { page, context: page.context() };
  }

  for (const width of [1440, 390] as const) {
    test(`shell @ ${String(width)}: band geometry, pixel diff, interaction parity`, async ({
      page,
      browser,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.goto(app('/sign-in?lang=en'));
      await signInByEmail(page, journeyEmail());
      await gateToConsents(page, { dob: '2000-01-01', residence: 'AZ', minor: false }, 'en');
      await finishGate(page, 'en');
      await page.goto(app('/settings'));
      await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();
      await settle(page);

      const mock = await mockupSettings(browser, width);
      const [buildBoxes, mockBoxes] = [await boxes(page), await boxes(mock.page)];
      const shots = {
        build: `app-${String(width)}-shell-build.png`,
        mockup: `app-${String(width)}-shell-mockup.png`,
      };
      const [buildShot, mockShot] = [
        await page.screenshot({ path: join(OUT, shots.build) }),
        await mock.page.screenshot({ path: join(OUT, shots.mockup) }),
      ];
      const crops: Record<string, unknown> = {};
      for (const [name, selector] of [
        ['left-rail', '.left-rail'],
        ['counselor-rail', '.counselor-rail'],
        ['mobile-topbar', '.mobile-topbar'],
      ] as const) {
        const [a, b] = [await unionBox(page, [selector]), await unionBox(mock.page, [selector])];
        if (a === null || b === null || a.height < 2 || b.height < 2) continue;
        const clip = (box: typeof a) => ({
          x: 0,
          y: box.y,
          width,
          height: Math.min(box.height, 900 - box.y),
        });
        crops[name] = await pixelDiff(
          browser,
          await page.screenshot({ clip: clip(a) }),
          await mock.page.screenshot({ clip: clip(b) }),
        );
      }
      const parity = { build: await interactions(page, width), mockup: await interactions(mock.page, width) };
      writeFileSync(
        join(OUT, `app-${String(width)}-summary.json`),
        `${JSON.stringify({ width, buildBoxes, mockBoxes, crops, parity, full: await pixelDiff(browser, buildShot, mockShot) }, null, 2)}\n`,
      );
      keep('app', shots.build, shots.mockup, `app-${String(width)}-summary.json`);
      await mock.context.close();

      // the shell's frame is the mockup's: same band widths, the rail and the counselor rail where the mockup puts them
      for (const band of ['left-rail', 'counselor-rail', 'mobile-topbar'] as const) {
        const [b, m] = [buildBoxes[band] ?? null, mockBoxes[band] ?? null];
        expect(b === null, `${band} presence`).toBe(m === null);
        if (b !== null && m !== null) {
          expect(Math.abs(b.width - m.width), `${band} width`).toBeLessThanOrEqual(1);
          expect(Math.abs(b.x - m.x), `${band} x`).toBeLessThanOrEqual(1);
        }
      }
      expect(parity.build).toEqual(parity.mockup);
    });
  }

  test('sign-in card vs the founder modal; gate and settings screens kept for the coordinator', async ({
    page,
    browser,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto(app('/sign-in?lang=en'));
    await settle(page);
    await page.screenshot({ path: join(OUT, 'app-signin-1440-build.png'), fullPage: true });
    // the founder's sign-in modal (landing mockup, "Log in" -> step 4) next to the build's card
    const mock = await mockupPage(browser, 1440, `http://127.0.0.1:${String(MOCKUP_PORT)}/__fonts.css`);
    await mock.emulateMedia({ reducedMotion: 'reduce' });
    await mock.goto(`http://127.0.0.1:${String(MOCKUP_PORT)}/mockup/index.html`);
    await mock.locator('.nav-login').first().click();
    await settle(mock);
    const [buildCard, mockCard] = [
      await page.locator('.pm-card').screenshot({ path: join(OUT, 'app-signin-card-build.png') }),
      await mock.locator('#previewModalCard').screenshot({ path: join(OUT, 'app-signin-card-mockup.png') }),
    ];
    const cardBoxes = {
      build: await page.locator('.pm-card').boundingBox(),
      mockup: await mock.locator('#previewModalCard').boundingBox(),
      diff: await pixelDiff(browser, buildCard, mockCard),
    };
    writeFileSync(join(OUT, 'app-signin-summary.json'), `${JSON.stringify(cardBoxes, null, 2)}\n`);
    await mock.context().close();
    expect(
      Math.abs((cardBoxes.build?.width ?? 0) - (cardBoxes.mockup?.width ?? 0)),
      'card width',
    ).toBeLessThanOrEqual(1);
    keep('app', 'app-signin-card-build.png', 'app-signin-card-mockup.png', 'app-signin-summary.json');
    await signInByEmail(page, journeyEmail());
    await gateToConsents(page, { dob: '2010-03-04', residence: 'AZ', minor: true }, 'en');
    await settle(page);
    await page.screenshot({ path: join(OUT, 'app-gate-1440-build.png'), fullPage: true });
    await finishGate(page, 'en');
    await page.goto(app('/settings'));
    await settle(page);
    await page.screenshot({ path: join(OUT, 'app-settings-1440-build.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await settle(page);
    await page.screenshot({ path: join(OUT, 'app-settings-390-build.png'), fullPage: true });
    keep(
      'app',
      'app-signin-1440-build.png',
      'app-gate-1440-build.png',
      'app-settings-1440-build.png',
      'app-settings-390-build.png',
    );
  });
});
