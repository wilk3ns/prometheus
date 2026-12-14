// ENG-T7 M-B5: the rest of the student app through the REAL local stack (the Caddy edge serving the local-adapter web-app build, a real
// apps/core on a scratch database), each test with its own student holding PAID applications seeded through the real surfaces only
// (support/apps-seed.ts):
//   - per locale x width (az/ru/en x 390/768/1440): Refer & Earn (server figures, the own code, Telegram share, never WhatsApp), Academic
//     profile (name from the server, minor switch from the date of birth, no sample values), Applications' Scenario A preview (keyboard
//     open, options disabled, Escape returns focus), the program-change sheet on a resolved application, Settings' Telegram link sheet
//     (a t.me deep link, not followed), the counselor rail's COPY-U1 AI disclosure; no WhatsApp anywhere in the document on any view or
//     open sheet (N-AF); axe, no overflow, <= 1 Ember, under the auto-guard
//     (zero storage, only the session cookie, nothing off-origin, no CSP report);
//   - en @ 1440: the profile name saved through PUT /profile and read back after a reload (cookie-only session);
//   - mockup comparison (1440 / 390): Refer and Profile bands, pixel diff and grammar, kept as app-refer-* / app-profile-* pairs.
//   needs: the playwright.journey.config.ts header stack, plus INFRA_PROFILE=local PG_DATABASE=<scratch> CORE_HTTP_PORT=<core> and
//   PROMETHEUS_VAULT_DIR (the seed's catalogue fixtures and the mockup).
import type { Page } from '@playwright/test';
import { copyString } from '@prometheus/copy/strings';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { seedPaidStudent, type AppsLocale } from '../../support/apps-seed.ts';
import { HOST, originUrl } from '../../support/edge.ts';
import { expect, test } from '../../support/guard.ts';
import { countPrimaryCtasPerViewport, overflowX } from '../../support/layout.ts';
import {
  KEEP,
  OUT,
  keep,
  mockupPage,
  pixelDiff,
  serveMockup,
  settle,
  unionBox,
} from '../../support/mockup-compare.ts';

const LOCALES: readonly AppsLocale[] = ['az', 'ru', 'en'];
const WIDTHS = [390, 768, 1440] as const;
const MAILPIT = process.env['MAILPIT_HTTP_URL'] ?? 'http://localhost:8025';
const VAULT = process.env['PROMETHEUS_VAULT_DIR'];
const ROOT = join(import.meta.dirname, '../../../..');
const FONT_ASSETS = join(ROOT, 'apps/web-public/dist/client/_astro');

test.use({ appSession: HOST.app });
test.beforeEach(async ({ context }) => {
  const octet = (): string => String(1 + Math.floor(Math.random() * 254));
  await context.setExtraHTTPHeaders({
    'cf-connecting-ip': `10.${octet()}.${octet()}.${octet()}`,
    'x-test-ip-country': 'AZ',
  });
});

const app = (path: string): string => originUrl('app', path);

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

async function signIn(page: Page, email: string, locale: AppsLocale): Promise<void> {
  await page.goto(app(`/sign-in?lang=${locale}`));
  const after = Date.now() - 1000;
  await page.locator('#signInEmail').fill(email);
  await page.locator('.pm-email-form button[type="submit"]').click();
  await expect(page.locator('#signInCode')).toBeVisible();
  await page.locator('#signInCode').fill(await otpFor(email, after));
  await page.locator('.pm-email-form button[type="submit"]').click();
  await expect(page.locator('#viewMatches, #viewApplications').first()).toBeVisible({ timeout: 15_000 });
  const narrow = (page.viewportSize()?.width ?? 1440) <= 820;
  if (narrow) await page.locator('.mobile-topbar .icon-btn-dark').click();
  await page.locator(`.rail-lang-btn[lang="${locale}"]`).click();
  if (narrow) await page.keyboard.press('Escape');
  await expect(page.locator('html')).toHaveAttribute('lang', locale);
}

/** M-B5 N-AF: no WhatsApp anywhere in the document as drawn (text, link targets, accessible names), whatever view or sheet is open. */
async function expectNoWhatsApp(page: Page, where: string): Promise<void> {
  const drawn = await page.evaluate(() =>
    [
      document.body.innerText,
      ...[...document.querySelectorAll('[href],[aria-label],[title],[alt]')].flatMap((el) =>
        ['href', 'aria-label', 'title', 'alt'].map((name) => el.getAttribute(name) ?? ''),
      ),
    ].join('\n'),
  );
  expect(drawn.toLowerCase(), `WhatsApp drawn on ${where}`).not.toMatch(/whats\s?app|wa\.me/);
}

async function go(page: Page, path: '/refer' | '/profile' | '/applications' | '/settings'): Promise<void> {
  const narrow = (page.viewportSize()?.width ?? 1440) <= 820;
  if (narrow) await page.locator('.mobile-topbar .icon-btn-dark').click();
  await page.locator(`a.nav-item[href="${path}"]`).click();
  if (narrow) await page.keyboard.press('Escape');
  await expect(page).toHaveURL(app(path));
}

async function expectLayout(page: Page): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  expect(await overflowX(page), 'horizontal overflow').toBeLessThanOrEqual(0);
  const perViewport = await countPrimaryCtasPerViewport(page);
  expect(
    Math.max(0, ...perViewport),
    `Ember CTAs per viewport ${JSON.stringify(perViewport)}`,
  ).toBeLessThanOrEqual(1);
}

for (const locale of LOCALES) {
  for (const width of WIDTHS) {
    test(`M-B5 ${locale} @ ${String(width)}: refer, profile, Scenario A, program change, Telegram, counselor disclosure`, async ({
      page,
      axe,
    }) => {
      test.setTimeout(180_000);
      await page.setViewportSize({ width, height: 900 });
      const student = await seedPaidStudent({ locale, programs: 2, resolved: 1 });
      await signIn(page, student.email, locale);

      // Refer & Earn: the server's figures and code; Telegram share; never WhatsApp
      await go(page, '/refer');
      await expect(page.locator('#referSeasonCap')).toContainText('€150.00');
      await expect(page.locator('#referAvailable')).toHaveText(/^€\d+\.\d{2}$/);
      const telegram = page.locator('#referTelegramBtn');
      if ((await telegram.count()) > 0) {
        await expect(telegram).toHaveAttribute('href', /^https:\/\/t\.me\/share\/url\?/);
        await expect(telegram).toHaveAttribute('rel', 'noopener noreferrer');
      } else await expect(page.locator('#referNoCode')).toBeVisible();
      await expectNoWhatsApp(page, 'Refer & Earn');
      await expectLayout(page);
      await axe(page);

      // Academic profile: the server's name, the minor switch from the date of birth (adult seed), no sample values
      await go(page, '/profile');
      await expect(page.locator('#profNameInput')).not.toHaveValue('');
      await expect(page.locator('#profMinorSwitch')).toHaveAttribute('aria-checked', 'false');
      for (const field of ['degree', 'diploma', 'gpa', 'ielts', 'budget'])
        await expect(page.locator(`#prof-${field}`)).toHaveValue('');
      await expectNoWhatsApp(page, 'Profile');
      await expectLayout(page);
      await axe(page);

      // Applications: the Scenario A preview by keyboard (Enter opens, options disabled, Escape returns focus)
      await go(page, '/applications');
      await expect(page.locator('.app-unlocked-card').first()).toBeVisible({ timeout: 15_000 });
      await page.locator('#openScenarioAModalBtn').focus();
      await page.keyboard.press('Enter');
      const modal = page.locator('#scenarioAModal');
      await expect(modal).toBeVisible();
      await expect(modal.locator('#scenarioASwapBtn')).toBeDisabled();
      await expect(modal.locator('#scenarioARefundBtn')).toBeDisabled();
      await expect(modal.locator('#scenarioAStatus')).toBeVisible();
      await expectNoWhatsApp(page, 'Applications + Scenario A');
      await axe(page);
      await page.keyboard.press('Escape');
      await expect(modal).toHaveCount(0);
      await expect(page.locator('#openScenarioAModalBtn')).toBeFocused();

      // the program change of the resolved application: the sheet lists the other matches; closing it changes nothing
      const swap = page.locator('.app-unlocked-card [data-swap]').first();
      await expect(swap).toBeVisible({ timeout: 30_000 });
      await swap.click();
      const sheet = page.locator('.modal-panel.modal-swap');
      await expect(sheet).toBeVisible();
      await expectNoWhatsApp(page, 'the program change sheet');
      await axe(page);
      await page.keyboard.press('Escape');
      await expect(sheet).toHaveCount(0);

      // Settings: the Telegram link sheet with a t.me deep link (shown, not followed)
      await go(page, '/settings');
      await page.locator('#settingsTelegramBtn').click();
      await expect(page.locator('#telegramOpenLink')).toHaveAttribute(
        'href',
        /^https:\/\/t\.me\/[A-Za-z0-9_]+\?start=/,
      );
      await expectNoWhatsApp(page, 'Settings + the Telegram sheet');
      await axe(page);
      await page.keyboard.press('Escape');

      // the counselor: the COPY-U1 AI notice before any question (the rail at 1440, the drawer below)
      // the rail is a drawer below 1180 px: its opener is the mobile top bar's Counselor pill (<= 820) or the tablet utility bar's button
      if (width <= 820) await page.locator('.mobile-topbar-right button.mobile-pill-btn').click();
      else if (width < 1180) await page.locator('.tablet-utility-bar .btn-outline-sm').click();
      await expect(page.locator('#counselorDisclosure')).toHaveText(
        copyString(locale, 'msg.counselor_ai_disclosure'),
      );
      await expect(page.locator('#counselorInput')).toBeEnabled();
      await expectNoWhatsApp(page, 'the counselor');
      if (width < 1180) await page.keyboard.press('Escape');
    });
  }
}

test('profile en @ 1440: the name is saved with PUT /profile and read back after a reload (cookie-only session)', async ({
  page,
}) => {
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const student = await seedPaidStudent({ locale: 'en', programs: 2, resolved: 1 });
  await signIn(page, student.email, 'en');
  await go(page, '/profile');
  await page.locator('#profNameInput').fill('Journey Student Renamed');
  const put = page.waitForResponse(
    (r) => new URL(r.url()).pathname === '/api/v1/profile' && r.request().method() === 'PUT',
  );
  await page.locator('#saveProfileBtn').click();
  expect((await put).status()).toBe(200);
  await expect(page.locator('#profileSavedStatus')).not.toBeEmpty();
  await page.reload();
  await expect(page.locator('#profNameInput')).toHaveValue('Journey Student Renamed', { timeout: 15_000 });
});

const MOCKUP_AVAILABLE = VAULT !== undefined && existsSync(join(VAULT, 'mockup', 'dashboard.html'));
const MOCKUP_PORT = 7199;
const VIEWS = {
  refer: {
    nav: 'navRefer',
    path: '/refer' as const,
    bands: [
      ['view-header', '#viewRefer .view-header'],
      ['stats', '#viewRefer .ledger-stats-grid'],
      ['share-card', '#viewRefer .refer-share-card'],
    ],
  },
  profile: {
    nav: 'navProfile',
    path: '/profile' as const,
    bands: [
      ['view-header', '#viewProfile .view-header'],
      ['form-grid', '#viewProfile .profile-form-grid'],
      ['toggle-row', '#viewProfile .profile-toggle-row'],
      ['form-foot', '#viewProfile .profile-form-foot'],
    ],
  },
} as const;

async function bands(page: Page, list: readonly (readonly [string, string])[]) {
  const out: Record<string, { y: number; height: number } | null> = {};
  for (const [name, selector] of list) {
    const box = await unionBox(page, [selector]);
    out[name] = box === null ? null : { y: Math.round(box.y), height: Math.round(box.height) };
  }
  return out;
}

test.describe('refer and profile vs founder mockup', () => {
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
    test(`refer + profile @ ${String(width)}: bands, pixel diff, grammar`, async ({ page, browser }) => {
      test.setTimeout(180_000);
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      const student = await seedPaidStudent({ locale: 'en', programs: 2, resolved: 1 });
      await signIn(page, student.email, 'en');
      const mock = await mockupPage(browser, width, `http://127.0.0.1:${String(MOCKUP_PORT)}/__fonts.css`);
      await mock.emulateMedia({ reducedMotion: 'reduce' });
      await mock.goto(`http://127.0.0.1:${String(MOCKUP_PORT)}/mockup/dashboard.html?minor=0`);
      const summary: Record<string, unknown> = { width };
      for (const [name, view] of Object.entries(VIEWS)) {
        await go(page, view.path);
        await settle(page);
        await mock.evaluate((target) => document.getElementById(target)?.click(), view.nav);
        await settle(mock);
        const b = await bands(page, view.bands);
        const m = await bands(mock, view.bands);
        const files = {
          build: `app-${name}-view-${String(width)}-build.png`,
          mockup: `app-${name}-view-${String(width)}-mockup.png`,
        };
        const [x, y] = [
          await page.screenshot({ path: join(OUT, files.build) }),
          await mock.screenshot({ path: join(OUT, files.mockup) }),
        ];
        summary[name] = { build: b, mockup: m, diff: await pixelDiff(browser, x, y) };
        keep('app', files.build, files.mockup);
        for (const [band] of view.bands)
          expect(b[band] === null, `${name} ${band} presence`).toBe(m[band] === null);
        // the view header carries the same slots (kicker, title, sub): same height where the text is the mockup's own (Refer); the
        // profile sub is REPLACED studio text (the mockup's promises a live re-match this form cannot do), so its line count may differ
        if (name === 'refer')
          expect(b['view-header']?.height, `${name} view-header height`).toBe(m['view-header']?.height);
      }
      const file = `app-mb5-${String(width)}-summary.json`;
      writeFileSync(join(OUT, file), `${JSON.stringify(summary, null, 2)}\n`);
      keep('app', file);
      mkdirSync(KEEP, { recursive: true });
      await mock.context().close();
    });
  }
});
