// M-A1 behaviour in Chromium: landing_engaged_10s (docs/12 AET, telemetry-core, GPC), locale routing and the language switch, keyboard
// paths, the az/ru glyph faces, the legal notice, and the two mailbox views wired to their real apps/core contracts. The API is answered
// by `page.route` with the exact shapes apps/core returns (msg/http/routes.ts, msg/http/mute-routes.ts, tel/http/routes.ts): this run has
// no backend, the request the page makes is what is asserted.
import { copyString } from '@prometheus/copy/strings';
import type { Page, Request } from '@playwright/test';
import { expect, test } from '../../support/guard.ts';
import { PORT, url } from '../../support/ports.ts';

const TOKEN = 'eyJhIjoiYXBwLTEiLCJlIjoxfQ.bWFjLXNpZ25hdHVyZQ';
const TELEMETRY = '/api/v1/telemetry/events';

/** Answers same-origin API calls with fixed JSON and records every request the page makes to `path`. */
async function answer(page: Page, path: string, status: number, body: unknown): Promise<Request[]> {
  const seen: Request[] = [];
  await page.route(url(PORT.public, path), async (route) => {
    seen.push(route.request());
    await route.fulfill(
      status === 204 ? { status } : { status, contentType: 'application/json', body: JSON.stringify(body) },
    );
  });
  return seen;
}

test.describe('landing_engaged_10s (funnel step 1, CLIENT)', () => {
  test('is sent once, only after 10 s of active visible dwell, with no identifiers beyond the batch', async ({
    page,
  }) => {
    await page.clock.install();
    const sent = await answer(page, TELEMETRY, 204, null);
    await page.goto(url(PORT.public, '/ru/'));
    await page.mouse.move(20, 20);
    await page.clock.runFor(9_000);
    expect(sent, 'nothing before 10 s').toHaveLength(0);
    await page.clock.runFor(2_000);
    await expect.poll(() => sent.length).toBe(1);
    const batch = sent[0]?.postDataJSON() as {
      locale: string;
      landing_path: string;
      events: { name: string; path: string }[];
    };
    expect(batch.locale).toBe('ru');
    expect(batch.landing_path).toBe('/ru/');
    expect(batch.events.map((e) => [e.name, e.path])).toEqual([['landing_engaged_10s', '/ru/']]);
    expect(sent[0]?.headers()['referer']).toBeUndefined();
    await page.clock.runFor(60_000);
    expect(sent, 'fires once per page view').toHaveLength(1);
  });

  test('a visit with no interaction is never engaged (arrival is not an interaction, R3a MED-7)', async ({
    page,
  }) => {
    await page.clock.install();
    const sent = await answer(page, TELEMETRY, 204, null);
    await page.goto(url(PORT.public, '/en/'));
    await page.clock.runFor(60_000);
    expect(sent).toHaveLength(0);
  });

  test('is never measured or sent under Global Privacy Control', async ({ page }) => {
    await page.addInitScript(() =>
      Object.defineProperty(Navigator.prototype, 'globalPrivacyControl', { get: () => true }),
    );
    await page.clock.install();
    const sent = await answer(page, TELEMETRY, 204, null);
    await page.goto(url(PORT.public, '/az/'));
    await page.mouse.move(10, 10);
    await page.clock.runFor(60_000);
    expect(sent).toHaveLength(0);
  });

  test('legal and mailbox pages send no telemetry at all', async ({ page }) => {
    await page.clock.install();
    const sent = await answer(page, TELEMETRY, 204, null);
    await page.goto(url(PORT.public, '/en/privacy/'));
    await page.clock.runFor(30_000);
    expect(sent).toHaveLength(0);
  });
});

test.describe('locale routing', () => {
  test('the bare root redirects to the default market (az)', async ({ page }) => {
    await page.goto(url(PORT.public, '/'));
    await expect(page).toHaveURL(url(PORT.public, '/az/'));
    await expect(page.locator('html')).toHaveAttribute('lang', 'az');
  });

  test('the language switch keeps the reader on the same page', async ({ page }) => {
    await page.goto(url(PORT.public, '/en/refund-policy/'));
    // T7 M-A3R: the legal pages sit on the ported landing header (its EN · AZ · RU group of links)
    await page.setViewportSize({ width: 1440, height: 900 });
    const group = page.locator('header').getByRole('group', { name: 'Language switcher' });
    await expect(group.getByRole('link', { name: 'EN', exact: true })).toHaveAttribute(
      'aria-current',
      'true',
    );
    await group.getByRole('link', { name: 'RU', exact: true }).click();
    await expect(page).toHaveURL(url(PORT.public, '/ru/refund-policy/'));
    await expect(page.locator('html')).toHaveAttribute('lang', 'ru');
    await expect(page.locator('h1')).toHaveText('Политика возврата и замены программ');
  });

  test('header anchors reach the landing sections from another page', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(url(PORT.public, '/en/terms/'));
    await page
      .getByRole('navigation', { name: 'Main navigation' })
      .getByRole('link', { name: 'FAQ' })
      .click();
    await expect(page).toHaveURL(url(PORT.public, '/en/#faq'));
    await expect(page.locator('#faq')).toBeInViewport();
  });

  test('CTAs link into the app origin with the locale (no app route is served here)', async ({ page }) => {
    await page.goto(url(PORT.public, '/az/'));
    const primary = page.locator('[data-cta="primary"]').first();
    await expect(primary).toHaveAttribute('href', 'https://app.prometheusedu.eu/start?lang=az');
    await expect(page.getByRole('link', { name: 'VƏ YA SƏSSİZ ÇATI SINA' }).first()).toHaveAttribute(
      'href',
      'https://app.prometheusedu.eu/start?lang=az&intake=chat',
    );
  });
});

test.describe('script switch (ADR-11.2, ADR-S-T7-06)', () => {
  for (const [locale, family, sample] of [
    ['az', 'Inter', 'ƏəĞğŞşİı'],
    ['ru', 'Inter', 'ЖжЩщЁё'],
    ['en', 'Plus Jakarta Sans', 'Aa'],
  ] as const) {
    test(`${locale} renders its glyphs in ${family}, self-hosted`, async ({ page }) => {
      const fonts: string[] = [];
      page.on('request', (r) => {
        if (r.resourceType() === 'font') fonts.push(new URL(r.url()).pathname);
      });
      await page.goto(url(PORT.public, `/${locale}/`));
      await page.evaluate(() => document.fonts.ready);
      const body = await page.evaluate(() => getComputedStyle(document.body).fontFamily);
      expect(body.startsWith(family === 'Inter' ? 'Inter' : '"Plus Jakarta Sans"')).toBe(true);
      expect(await page.evaluate(([f, s]) => document.fonts.check(`16px "${f}"`, s), [family, sample])).toBe(
        true,
      );
      expect(fonts.length).toBeGreaterThan(0);
      for (const path of fonts) expect(path).toMatch(/^\/_astro\/[\w.-]+\.woff2$/);
    });
  }
});

test.describe('keyboard', () => {
  test('skip link first, then the landing reachable and the FAQ operable without a pointer', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 900 });
    await page.goto(url(PORT.public, '/en/'));
    await page.keyboard.press('Tab');
    const skip = page.getByRole('link', { name: 'Skip to content' });
    await expect(skip).toBeFocused();
    await expect(skip).toBeInViewport();
    await page.keyboard.press('Enter');
    await expect(page.locator('main')).toBeFocused();
    // the next stop after main is the hero CTA, with a visible focus ring
    await page.keyboard.press('Tab');
    const cta = page.locator('[data-cta="primary"]').first();
    await expect(cta).toBeFocused();
    expect(await cta.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe('solid');
    const question = page.locator('#faq-1 summary');
    await question.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#faq-1')).toHaveAttribute('open', '');
    await page.keyboard.press('Space');
    await expect(page.locator('#faq-1')).not.toHaveAttribute('open', '');
  });
});

test.describe('legal pages (legal/03, verbatim az/ru/en)', () => {
  for (const [locale, entity, pending] of [
    ['az', 'Hüquqi şəxs (Xidmət təminatçısı):', 'Lokal özünə-hostinq nüsxəsi — Şirkət qeydiyyatı gözlənilir'],
    [
      'ru',
      'Юридическое лицо (Поставщик услуг):',
      'Локальный self-hosted экземпляр — регистрация компании ожидается',
    ],
    ['en', 'Legal Entity (Service Provider):', 'Local Self-Hosted Instance — Corporate Registration Pending'],
  ] as const) {
    test(`imprint (${locale}): localized lines, Estonian dispute bodies linked safely, no EU ODR link`, async ({
      page,
    }) => {
      await page.goto(url(PORT.public, `/${locale}/legal/imprint/`));
      const notice = page.locator('main dl');
      await expect(notice.locator('dt')).toHaveCount(7);
      await expect(notice).toContainText(entity);
      await expect(notice.locator('[data-imprint-field="registry_code"] dd')).toHaveText(pending);
      await expect(notice.locator('a[href="mailto:support@prometheusedu.eu"]')).toHaveCount(1);
      for (const host of ['https://komisjon.ee/', 'https://ttja.ee/'])
        await expect(notice.locator(`a[href="${host}"]`)).toHaveAttribute('rel', 'noopener noreferrer');
      expect(await page.locator('a[href*="odr"]').count()).toBe(0);
      // the registration values cannot reach the page yet: flagged, so the release gate refuses this build
      await expect(
        page.locator('[data-legal-pending="imprint"][data-imprint-mode="local-pending"]'),
      ).toHaveCount(1);
    });
  }

  for (const [path, sections, titles] of [
    ['/terms/', 8, { az: 'İstifadə Şərtləri', ru: 'Условия использования', en: 'Terms of Service' }],
    ['/privacy/', 6, { az: 'Məxfilik Siyasəti', ru: 'Политика конфиденциальности', en: 'Privacy Policy' }],
    [
      '/refund-policy/',
      5,
      {
        az: 'Geri Ödəniş və Proqram Dəyişmə Siyasəti',
        ru: 'Политика возврата и замены программ',
        en: 'Refund & Program-Swap Policy',
      },
    ],
  ] as const) {
    test(`${path} shows the approved text of its locale, with no pending marker and no raw Markdown`, async ({
      page,
    }) => {
      for (const locale of ['az', 'ru', 'en'] as const) {
        await page.goto(url(PORT.public, `/${locale}${path}`));
        await expect(page.locator('h1')).toHaveText(titles[locale]);
        await expect(page.locator('main h2')).toHaveCount(sections);
        await expect(page.locator('main [data-legal-pending]')).toHaveCount(0);
        expect(await page.locator('main').innerText()).not.toMatch(/\*\*|`|\]\(|####/);
        await expect(page.locator('footer a[aria-current="page"]')).toHaveCount(1);
      }
    });
  }

  test('the terms link the refund policy of the same locale', async ({ page }) => {
    for (const locale of ['az', 'ru', 'en']) {
      await page.goto(url(PORT.public, `/${locale}/terms/`));
      await page.locator('main a[href$="/refund-policy/"]').click();
      await expect(page).toHaveURL(url(PORT.public, `/${locale}/refund-policy/`));
    }
  });
});

test('the prerendered mailbox pages offer no action before the island has read its token', async ({
  request,
}) => {
  for (const path of ['/en/unsubscribe/', '/az/reminders/mute/', '/reminders/mute/']) {
    const html = await (await request.get(url(PORT.public, path))).text();
    // the page's own content (the header's menu button and the drawer are chrome, outside <main>)
    const main = html.slice(html.indexOf('<main'), html.indexOf('</main>'));
    expect(main).toContain('<astro-island');
    expect(main).not.toContain('<button');
  }
});

test.describe('1-tap unsubscribe (POST /api/v1/public/unsubscribe/:token)', () => {
  test('posts on the tap only and shows msg.marketing_unsubscribed verbatim', async ({ page, axe }) => {
    const sent = await answer(page, `/api/v1/public/unsubscribe/${TOKEN}`, 200, { unsubscribed: true });
    await page.goto(url(PORT.public, `/az/unsubscribe/#u=${TOKEN}`));
    const action = page.getByRole('button', { name: 'Reklam e-poçtlarından imtina et' });
    await expect(action).toBeVisible();
    expect(new URL(page.url()).hash, 'capability scrubbed from the address bar').toBe('');
    expect(sent).toHaveLength(0);
    await action.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('status')).toHaveText(copyString('az', 'msg.marketing_unsubscribed'));
    expect(sent).toHaveLength(1);
    expect(sent[0]?.method()).toBe('POST');
    expect(sent[0]?.headers()['referer']).toBeUndefined();
    await axe(page);
  });

  test('a forged or expired token (uniform 404) shows the invalid-link state', async ({
    page,
    axe,
    expectHttpError,
  }) => {
    expectHttpError(404, `/api/v1/public/unsubscribe/${TOKEN}`);
    await answer(page, `/api/v1/public/unsubscribe/${TOKEN}`, 404, { code: 'NOT_FOUND', status: 404 });
    await page.goto(url(PORT.public, `/en/unsubscribe/#u=${TOKEN}`));
    await page.getByRole('button', { name: 'Unsubscribe from promotional emails' }).click();
    await expect(page.getByRole('alert')).toHaveText('This unsubscribe link is invalid or no longer works.');
    await expect(page.getByRole('button')).toHaveCount(0);
    await axe(page);
  });

  test('a link without its token explains itself and offers nothing', async ({ page, axe }) => {
    await page.goto(url(PORT.public, '/ru/unsubscribe/'));
    await expect(page.getByRole('status')).toHaveText('Ссылка неполная. Откройте её снова из письма.');
    await expect(page.locator('main').getByRole('button')).toHaveCount(0);
    await axe(page);
  });
});

test.describe('1-tap portal reminder mute (POST /api/v1/public/reminders/mute)', () => {
  test('one tap on an answer mutes with {token, outcome}', async ({ page, axe }) => {
    const sent = await answer(page, '/api/v1/public/reminders/mute', 200, { muted: true });
    await page.goto(url(PORT.public, `/ru/reminders/mute/#m=${TOKEN}`));
    await expect(page.getByRole('group', { name: copyString('ru', 'msg.portal_mute.prompt') })).toBeVisible();
    await axe(page);
    await page.getByRole('button', { name: copyString('ru', 'msg.portal_mute.accepted') }).click();
    await expect(page.getByRole('status')).toHaveText(copyString('ru', 'msg.portal_mute.confirmed'));
    expect(sent.map((r) => r.postDataJSON() as unknown)).toEqual([{ token: TOKEN, outcome: 'ACCEPTED' }]);
    await axe(page);
  });

  test('the documented locale-less link form renders the default locale', async ({ page }) => {
    const sent = await answer(page, '/api/v1/public/reminders/mute', 200, { muted: true });
    await page.goto(url(PORT.public, `/reminders/mute/#m=${TOKEN}`));
    await expect(page.locator('html')).toHaveAttribute('lang', 'az');
    await page.getByRole('button', { name: copyString('az', 'msg.portal_mute.just_mute') }).click();
    await expect(page.getByRole('status')).toBeVisible();
    expect(sent.map((r) => r.postDataJSON() as unknown)).toEqual([
      { token: TOKEN, outcome: 'STILL_WAITING' },
    ]);
  });

  test('a throttled request shows the localized rate-limit message and keeps the answers', async ({
    page,
    expectHttpError,
  }) => {
    expectHttpError(429, '/api/v1/public/reminders/mute');
    await answer(page, '/api/v1/public/reminders/mute', 429, { code: 'RATE_LIMITED', status: 429 });
    await page.goto(url(PORT.public, `/en/reminders/mute/#m=${TOKEN}`));
    await page.getByRole('button', { name: copyString('en', 'msg.portal_mute.rejected') }).click();
    await expect(page.getByRole('alert')).toContainText('Too many attempts');
    await expect(page.getByRole('group').getByRole('button')).toHaveCount(3);
  });
});

// R3b fixes (N-3, N-5, N-6) in a real browser
test.describe('R3b: tabs, mailbox language switch, drawer', () => {
  test('the readiness tabs: one tab stop, arrow keys move and select', async ({ page }) => {
    await page.goto(url(PORT.public, '/en/'));
    const tabs = page.locator('.state-toggle [role="tab"]');
    await expect(tabs.nth(1)).toHaveAttribute('tabindex', '-1');
    await tabs.nth(0).focus();
    await page.keyboard.press('ArrowRight');
    await expect(tabs.nth(1)).toBeFocused();
    await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
    await expect(tabs.nth(1)).toHaveAttribute('tabindex', '0');
    await expect(tabs.nth(0)).toHaveAttribute('tabindex', '-1');
    await expect(page.locator('#dualTitle')).toHaveText('…or ready to apply now.');
    await page.keyboard.press('ArrowRight');
    await expect(tabs.nth(0)).toBeFocused();
    await expect(tabs.nth(0)).toHaveAttribute('aria-selected', 'true');
    for (const tab of await tabs.all())
      expect((await tab.getAttribute('aria-controls'))?.split(' ')).toEqual([
        'dualMatchCard',
        'dualTitle',
        'dualSub',
      ]);
  });

  test('switching language on the unsubscribe view keeps the action (the token rides the fragment, then is scrubbed)', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(url(PORT.public, `/en/unsubscribe/#u=${TOKEN}`));
    await expect(
      page
        .getByRole('button')
        .filter({ hasText: /unsubscribe/i })
        .first(),
    ).toBeVisible();
    await page.locator('.header-nav a.lang-btn[hreflang="ru"]').click();
    await expect(page).toHaveURL(url(PORT.public, '/ru/unsubscribe/'));
    await expect(page.locator('html')).toHaveAttribute('lang', 'ru');
    // the view read the carried token: it offers the action instead of the "incomplete link" state
    await expect(page.locator('main button')).toHaveCount(1);
    expect(new URL(page.url()).hash).toBe('');
  });

  test('the mobile drawer closes when the viewport widens past 960 px', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 800 });
    await page.goto(url(PORT.public, '/en/terms/'));
    await page.locator('#mobileMenuOpen').click();
    await expect(page.locator('#mobileDrawer')).toBeVisible();
    await page.setViewportSize({ width: 1200, height: 800 });
    await expect(page.locator('#mobileDrawer')).toBeHidden();
    await expect(page.locator('#mobileMenuOpen')).toHaveAttribute('aria-expanded', 'false');
  });
});
