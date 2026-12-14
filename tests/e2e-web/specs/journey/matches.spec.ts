// ENG-T7 M-B3 (part 1): the Stage 2 matches view (`/`, port of vault mockup/dashboard.html #viewMatches) through the REAL local stack: the
// Caddy edge serving the local-adapter build of apps/web-app and a real apps/core on a scratch database. Each locale gets its own student
// from `pnpm e2e:seed` (scenario `student-matched`: the signed voice post-call persisted the matches), signed in by the Mailpit code.
// Per locale x width: the real match cards, filters, the "why you qualify" rows, keyboard shortlist through POST /matches/:id/shortlist,
// a one-program cart refused by the server (422 MIN_CART_2_APPS_115_EUR, its own text), a two-program cart priced by POST /cart/quote
// (every cart figure equals the quote's field), Undo, axe, no overflow, at most one Ember CTA per viewport, under the auto-guard.
// The mockup comparison (1440 / 390) keeps app-matches-* pairs in .mockup-compare-keep/.
//   needs: the playwright.journey.config.ts header stack, plus INFRA_PROFILE=local PG_DATABASE=<scratch> CORE_HTTP_PORT=<core> and
//   PROMETHEUS_VAULT_DIR (the seed's catalogue fixtures and the mockup).
import type { Page, Response } from '@playwright/test';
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
const VAULT = process.env['PROMETHEUS_VAULT_DIR'];
const HERE = import.meta.dirname;
const ROOT = join(HERE, '../../../..');
const FONT_ASSETS = join(ROOT, 'apps/web-public/dist/client/_astro');
const SHOTS = 'test-results/matches-journey';

/** The mockup's own words the journey drives by (apps/web-app/src/mockup/dashboard-copy.ts, byte-checked against the vault). */
const ADD = { en: '+ Add to Shortlist', az: '+ Siyahıya əlavə et', ru: '+ В список подачи' } as const;
const HIDE = {
  en: 'Hide eligibility rules',
  az: 'Uyğunluq qaydalarını gizlət',
  ru: 'Скрыть правила проверки',
} as const;
const CONTINUE = { en: 'Continue to Checkout', az: 'Ödənişə keç', ru: 'Перейти к оплате' } as const;

test.use({ appSession: HOST.app });
test.beforeEach(async ({ context }) => {
  const octet = (): string => String(1 + Math.floor(Math.random() * 254));
  await context.setExtraHTTPHeaders({ 'cf-connecting-ip': `10.${octet()}.${octet()}.${octet()}` });
});

const app = (path: string): string => originUrl('app', path);

/** A `student-matched` applicant through the real surfaces only (the seed never writes to the database). */
function seedStudent(): string {
  const email = `matches.${randomUUID().slice(0, 12)}@example.test`;
  execFileSync(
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
    { cwd: ROOT, stdio: 'pipe', env: process.env },
  );
  return email;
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
  // the portal opens in the account's language (the seed's); the rail's language buttons switch it
  const narrow = (page.viewportSize()?.width ?? 1440) <= 820;
  if (narrow) await page.locator('.mobile-topbar .icon-btn-dark').click();
  await page.locator(`.rail-lang-btn[lang="${locale}"]`).click();
  if (narrow) await page.keyboard.press('Escape');
  await expect(page.locator('html')).toHaveAttribute('lang', locale);
}

async function expectLayout(page: Page): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  expect(await overflowX(page), 'horizontal overflow').toBeLessThanOrEqual(0);
  const perViewport = await countPrimaryCtasPerViewport(page);
  expect(
    Math.max(...perViewport),
    `Ember CTAs per viewport ${JSON.stringify(perViewport)}`,
  ).toBeLessThanOrEqual(1);
}

const shortlistAnswer = (page: Page): Promise<Response> =>
  page.waitForResponse((r) => /\/api\/v1\/matches\/[^/]+\/shortlist$/.test(new URL(r.url()).pathname));
const quoteAnswer = (page: Page): Promise<Response> =>
  page.waitForResponse((r) => new URL(r.url()).pathname === '/api/v1/cart/quote');

/**
 * Leaves the server-side shortlist empty (the per-locale student is shared by the three widths). The step that leaves exactly one program
 * makes the SPA re-quote a one-program cart, which the server refuses (422): declared, never ignored.
 */
async function clearShortlist(
  page: Page,
  expectHttpError: (status: number, target: string) => void,
): Promise<void> {
  for (let i = 0; i < 12; i += 1) {
    const inList = page.locator('.shortlist-btn.is-in');
    const count = await inList.count();
    if (count === 0) return;
    if (count === 2) expectHttpError(422, '/api/v1/cart/quote');
    const answered = page.waitForResponse((r) => r.url().includes('/shortlist'));
    const requoted = count === 2 ? quoteAnswer(page) : null;
    // by keyboard: at tablet width the sticky cart bar may cover the button
    await inList.first().focus();
    await page.keyboard.press('Enter');
    await answered;
    await expect(inList).toHaveCount(count - 1);
    await requoted;
  }
}

const STUDENTS = new Map<Locale, string>();

for (const locale of LOCALES) {
  test.describe(`matches ${locale}`, () => {
    test.beforeAll(() => {
      STUDENTS.set(locale, seedStudent());
    });

    for (const width of WIDTHS) {
      test(`${locale} @ ${String(width)}: cards, filters, rules, keyboard shortlist, server cart, Undo`, async ({
        page,
        axe,
        expectHttpError,
      }) => {
        await page.setViewportSize({ width, height: 900 });
        await signIn(page, STUDENTS.get(locale) ?? '', locale);
        await clearShortlist(page, expectHttpError);
        const cards = page.locator('.match-card');
        expect(await cards.count()).toBeGreaterThan(1);
        await expect(page.locator('.mono-season-pill').first()).toHaveText(/^\d{4}-(FALL|SPRING)$/);
        await expectLayout(page);
        await axe(page);

        // the rules of the first card, by keyboard
        const why = cards.first().locator('.qualify-toggle-btn');
        await expect(why).toContainText(HIDE[locale]);
        // the first two cards open on load, as in the mockup; the toggle closes and reopens by keyboard
        await expect(why).toHaveAttribute('aria-expanded', 'true');
        await why.focus();
        await page.keyboard.press('Enter');
        await expect(why).toHaveAttribute('aria-expanded', 'false');
        await expect(cards.first().locator('.qualify-rules-panel')).toHaveCount(0);
        await page.keyboard.press('Enter');
        await expect(why).toHaveAttribute('aria-expanded', 'true');
        await expect(cards.first().locator('.qualify-rules-panel .rule-row').first()).toBeVisible();
        await axe(page);

        // one program: the server refuses the cart (its own text, no client price)
        expectHttpError(422, '/api/v1/cart/quote');
        const first = cards.nth(0).locator('.shortlist-btn');
        await expect(first).toHaveText(ADD[locale]);
        await first.focus();
        const one = shortlistAnswer(page);
        const refused = quoteAnswer(page);
        await page.keyboard.press('Enter');
        expect(((await (await one).json()) as { is_shortlisted: boolean }).is_shortlisted).toBe(true);
        const refusal = await refused;
        expect(refusal.status()).toBe(422);
        expect(((await refusal.json()) as { code: string }).code).toBe('MIN_CART_2_APPS_115_EUR');
        await expect(first).toHaveAttribute('aria-pressed', 'true');
        await expect(page.locator('.cart-bar-eur')).toHaveCount(0);
        await expect(page.locator('.btn-ember-cart')).toBeDisabled();

        // two programs: every cart figure is the quote's
        const second = cards.nth(1).locator('.shortlist-btn');
        await second.focus();
        const two = quoteAnswer(page);
        await page.keyboard.press('Enter');
        const quote = (await (await two).json()) as {
          lines: unknown[];
          gross_eur_cents: number;
          approx_azn: number;
          tier1_kind: string;
          founding_beta_applied?: boolean;
          campaign?: { label_key: string; percent: number } | null;
        };
        expect(quote.lines).toHaveLength(2);
        const euros = (quote.gross_eur_cents / 100).toFixed(2);
        await expect(page.locator('.cart-bar-eur')).toHaveText(`€${euros}`);
        await expect(page.locator('.cart-bar-azn')).toHaveText(`≈ ${String(quote.approx_azn)} AZN`);
        // ADR-S-T7-23b: the pill says the server's offer: the Founding Beta campaign (new server) or the legacy beta flag (old server)
        const beta =
          quote.campaign === undefined
            ? quote.tier1_kind === 'FOUNDING_BETA'
            : quote.campaign?.label_key === 'campaign.founding_beta';
        if (beta) await expect(page.locator('.cart-bar-bundle')).toHaveText('FOUNDING BETA');
        else if (quote.campaign?.label_key === 'campaign.sale')
          await expect(page.locator('.cart-bar-bundle')).toHaveText(`−${String(quote.campaign.percent)}%`);
        await expect(page.getByRole('button', { name: new RegExp(CONTINUE[locale]) })).toBeEnabled();
        await expectLayout(page);
        await axe(page);
        await page.screenshot({ path: `${SHOTS}/matches-${locale}-${String(width)}.png`, fullPage: true });

        // remove + Undo: the server's flag again (the one-program cart in between is refused again)
        expectHttpError(422, '/api/v1/cart/quote');
        await second.focus();
        await page.keyboard.press('Enter');
        await expect(page.locator('.toast-undo-btn')).toBeVisible();
        const undone = shortlistAnswer(page);
        await page.locator('.toast-undo-btn').click();
        expect(((await (await undone).json()) as { is_shortlisted: boolean }).is_shortlisted).toBe(true);
        await expect(second).toHaveAttribute('aria-pressed', 'true');

        // filters: every tier pill is a pressed toggle; All brings every card back
        const total = await cards.count();
        for (const pill of await page.locator('.filter-group').nth(1).locator('.filter-pill').all()) {
          await pill.click();
          await expect(pill).toHaveAttribute('aria-pressed', 'true');
        }
        await page.locator('.filter-group').nth(1).locator('.filter-pill').first().click();
        await expect(cards).toHaveCount(total);

        await page.getByRole('button', { name: new RegExp(CONTINUE[locale]) }).click();
        await expect(page).toHaveURL(app('/checkout'));
      });
    }
  });
}

const MOCKUP_AVAILABLE = VAULT !== undefined && existsSync(join(VAULT, 'mockup', 'dashboard.html'));
const MOCKUP_PORT = 7196;
const BANDS = [
  ['view-header', '#viewMatches .view-header'],
  ['profile-strip', '#profileStrip'],
  ['filter-bar', '#matchesFilterBar'],
  ['first-card', '#matchesStream .match-card'],
  ['card-head', '#matchesStream .match-card .match-card-head'],
  ['fee-strip', '#matchesStream .match-card .dual-fee-strip'],
  ['card-footer', '#matchesStream .match-card .match-card-footer'],
  ['cart-bar', '.cart-bar-obsidian'],
] as const;

async function bands(page: Page): Promise<Record<string, { y: number; height: number } | null>> {
  const out: Record<string, { y: number; height: number } | null> = {};
  for (const [name, selector] of BANDS) {
    const box = await unionBox(page, [selector]);
    out[name] = box === null ? null : { y: Math.round(box.y), height: Math.round(box.height) };
  }
  return out;
}

test.describe('matches vs founder mockup', () => {
  test.skip(!MOCKUP_AVAILABLE, 'needs PROMETHEUS_VAULT_DIR (the vault holds mockup/)');
  let server: Awaited<ReturnType<typeof serveMockup>> | undefined;
  let student = '';
  test.beforeAll(async () => {
    mkdirSync(OUT, { recursive: true });
    server = await serveMockup(MOCKUP_PORT, FONT_ASSETS, [
      ['/mockup/', join(VAULT ?? '', 'mockup')],
      ['/brand/', join(VAULT ?? '', 'brand')],
    ]);
    student = seedStudent();
  });
  test.afterAll(async () => {
    await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
  });

  for (const width of [1440, 390] as const) {
    test(`matches @ ${String(width)}: bands, pixel diff, interaction parity`, async ({
      page,
      browser,
      expectHttpError,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await signIn(page, student, 'en');
      await clearShortlist(page, expectHttpError);
      expectHttpError(422, '/api/v1/cart/quote');
      for (const i of [0, 1]) {
        const answered = quoteAnswer(page);
        await page.locator('.match-card').nth(i).locator('.shortlist-btn').click();
        await answered;
      }
      await expect(page.locator('.cart-bar-eur')).toBeVisible();
      // the shortlist clicks scrolled the canvas: both pages are compared from the top of the view
      await page.evaluate(() => {
        document.getElementById('centerCanvas')?.scrollTo(0, 0);
        window.scrollTo(0, 0);
      });
      await settle(page);

      const mock = await mockupPage(browser, width, `http://127.0.0.1:${String(MOCKUP_PORT)}/__fonts.css`);
      await mock.emulateMedia({ reducedMotion: 'reduce' });
      await mock.goto(`http://127.0.0.1:${String(MOCKUP_PORT)}/mockup/dashboard.html`);
      await settle(mock);

      const [build, mockup] = [await bands(page), await bands(mock)];
      const names = {
        build: `app-matches-${String(width)}-build.png`,
        mockup: `app-matches-${String(width)}-mockup.png`,
      };
      const [a, b] = [
        await page.screenshot({ path: join(OUT, names.build) }),
        await mock.screenshot({ path: join(OUT, names.mockup) }),
      ];
      // interaction parity: the first card's rules are open on load in both and the toggle closes and reopens them in both
      const parity = async (p: Page): Promise<Record<string, boolean>> => {
        const card = p.locator('#matchesStream .match-card').first();
        const openOnLoad = await card.locator('.qualify-rules-panel').isVisible();
        await card.locator('.qualify-toggle-btn').click();
        const openAfterClick = await card.locator('.qualify-rules-panel').isVisible();
        await card.locator('.qualify-toggle-btn').click();
        return {
          openOnLoad,
          openAfterClick,
          openAfterSecondClick: await card.locator('.qualify-rules-panel').isVisible(),
        };
      };
      const interaction = { build: await parity(page), mockup: await parity(mock) };
      writeFileSync(
        join(OUT, `app-matches-${String(width)}-summary.json`),
        `${JSON.stringify({ width, build, mockup, interaction, full: await pixelDiff(browser, a, b) }, null, 2)}\n`,
      );
      keep('app', names.build, names.mockup, `app-matches-${String(width)}-summary.json`);
      await mock.context().close();

      for (const band of ['view-header', 'profile-strip', 'filter-bar', 'first-card', 'cart-bar'] as const)
        expect(build[band] === null, `${band} presence`).toBe(mockup[band] === null);
      expect(interaction.build).toEqual(interaction.mockup);
    });
  }
});
