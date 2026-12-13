// T7 M-A3R visual proof (founder directive 2026-12-14): the founder's pay. mockup (vault mockup/pay.html + pay.css + pay.js, served
// read-only with vault brand/tokens.css from PROMETHEUS_VAULT_DIR) next to the build of the ported page (the stand-in payment build in
// dist/mockup-compare/, support/build-mockup-compare.ts: the mockup's own card fields, under the public CSP and the auto-guard), in en at
// 1440, 768 and 390 px. The build is fed the mockup's own sample order through `page.route` with core's /pay/resolve shape (Leyla
// Mammadova, Warsaw / Debrecen / Polimi, <18, VAT included; no real student). Full page plus band by band, paired screenshots in
// test-results/mockup-compare/ (the 1440 and 390 full-page pairs are kept in .mockup-compare-keep/), band heights and a pixel diff per band
// in pay-summary.json, and the scripted behaviour (language pill, accordion, the amber pulse on a missing confirmation, the guardian
// checks, payment to the paid view, the Parent Pulse, the decline sheet) exercised in both with the resulting states compared.
import { mkdirSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { join, resolve } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test } from '../../support/guard.ts';
import {
  OUT,
  keep,
  mockupPage,
  pixelDiff,
  serveMockup,
  settle,
  unionBox,
} from '../../support/mockup-compare.ts';
import { PORT, url } from '../../support/ports.ts';

const VAULT = process.env['PROMETHEUS_VAULT_DIR'];
const AVAILABLE = VAULT !== undefined;
const BUILD_ASSETS = join(
  import.meta.dirname,
  '../../../../apps/web-public/dist/mockup-compare/client/_astro',
);
const WIDTHS = [1440, 768, 390] as const;
const TOKEN = 'm'.repeat(21) + '_' + 'K'.repeat(21);
const MOCKUP_URL = url(PORT.mockupPay, '/mockup/pay.html?lang=en');
const BUILD_URL = url(PORT.mockupPayBuild, `/pay/#${TOKEN}`);

test.skip(!AVAILABLE, 'needs PROMETHEUS_VAULT_DIR (the vault holds mockup/; this repo and CI do not)');

/** The mockup's bands, matched by the mockup's own selectors (the port keeps every class name and id). */
const SECTIONS: readonly (readonly [string, readonly string[]])[] = [
  ['01-header', ['.pay-header']],
  ['02-order-card', ['.order-card']],
  ['03-vat', ['#payVatCard']],
  ['04-reassurance', ['.accordion-card']],
  ['05-consents', ['.consent-section']],
  ['06-payment', ['.payment-card']],
  ['07-concierge', ['.concierge-card']],
];

/** The mockup's sample order (pay.js CATALOG warsaw, debrecen, polimi; 10% bundle; ≈ 404 AZN) in core's /pay/resolve shape. */
const line = (id: string, university: string, program: string, cents: number, source: string) => ({
  program_id: `sample:${id}`,
  university_name: university,
  program_name: program,
  source_url: source,
  admission_season: '2027-FALL',
  pricing_tier: cents === 9500 ? 'T3' : 'T2',
  unit_price_eur_cents: cents,
  discount_eur_cents: 0,
  effective_cash_eur_cents: cents,
});
const ORDER = {
  order_ref: 'PRM-2027-SAMPLE0001',
  student_full_name: 'Leyla Mammadova',
  lines: [
    line('warsaw', 'University of Warsaw', 'BSc Computer Science', 7200, 'https://www.uw.edu.pl/en/'),
    line(
      'debrecen',
      'University of Debrecen',
      'BSc Computer Science',
      7200,
      'https://stipendiumhungaricum.hu/apply/',
    ),
    line(
      'polimi',
      'Politecnico di Milano',
      'BSc / MSc Computer Science & Engineering',
      9500,
      'https://www.polimi.it/en/prospective-students/how-to-apply',
    ),
  ],
  totals: {
    list_subtotal_eur_cents: 23900,
    tier1_discount_eur_cents: 2390,
    promo_discount_eur_cents: 0,
    swap_credit_used_eur_cents: 0,
    promo_credit_used_eur_cents: 0,
    gross_eur_cents: 21510,
    vat_eur_cents: 0,
    net_eur_cents: 21510,
    approx_azn: 404,
    vat_block_state: 'VAT_18_INCLUDED_BADGE',
  },
  priced_sha256: 'd'.repeat(64),
  vat_block_state: 'VAT_18_INCLUDED_BADGE',
  requires_guardian: true,
  locale_default: 'en',
};
const FAKE_SECRET = `pi_fake_${'0a'.repeat(12)}_secret_${'f'.repeat(16)}`;

/** Answers every API call the ported page makes, as core would for this sample order (fictional data, nothing leaves the machine). */
async function stubApi(page: Page): Promise<void> {
  const json = (body: unknown, status = 200) => ({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });
  await page.route(url(PORT.mockupPayBuild, '/api/v1/pay/resolve'), (route) =>
    route.fulfill(
      json({ ...ORDER, expires_at: new Date(Date.now() + (23 * 3600 + 41 * 60 + 18) * 1000).toISOString() }),
    ),
  );
  await page.route(url(PORT.mockupPayBuild, '/api/v1/telemetry/parent-session'), (route) =>
    route.fulfill(json({})),
  );
  await page.route(url(PORT.mockupPayBuild, '/api/v1/telemetry/events'), (route) =>
    route.fulfill({ status: 204 }),
  );
  await page.route(url(PORT.mockupPayBuild, '/api/v1/pay/checkout'), (route) =>
    route.fulfill(json({ order_ref: ORDER.order_ref, payment_intent_client_secret: FAKE_SECRET })),
  );
  await page.route(url(PORT.mockupPayBuild, '/api/v1/pay/status'), (route) =>
    route.fulfill(json({ state: 'PAID', order_ref: ORDER.order_ref })),
  );
  await page.route(url(PORT.mockupPayBuild, '/api/v1/feedback/parent/start'), (route) =>
    route.fulfill(json({})),
  );
  await page.route(url(PORT.mockupPayBuild, '/api/v1/feedback/parent'), (route) =>
    route.fulfill(json({ id: 'fb_sample' }, 201)),
  );
}

let server: Server | undefined;

test.beforeAll(async () => {
  if (!AVAILABLE) return;
  mkdirSync(OUT, { recursive: true });
  const vault = resolve(VAULT ?? '');
  server = await serveMockup(PORT.mockupPay, BUILD_ASSETS, [
    ['/mockup/', join(vault, 'mockup')],
    ['/brand/', join(vault, 'brand')],
  ]);
});

test.afterAll(async () => {
  await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
});

const fontsUrl = url(PORT.mockupPay, '/__fonts.css');

async function openBuild(page: Page, width: number): Promise<void> {
  await page.setViewportSize({ width, height: 900 });
  await stubApi(page);
  await page.goto(BUILD_URL);
  await expect(page.locator('#orderHeading')).toBeVisible();
  // the stand-in card fields are mounted (the mockup's own .card-grid)
  await expect(page.locator('#payCardNumber')).toBeVisible();
}

const summary: Record<
  string,
  Record<
    string,
    { mockup: number | null; build: number | null; delta: number | null; diffPercent: number | null }
  >
> = {};

for (const width of WIDTHS) {
  test(`static parity at ${String(width)} px (en, reduced motion): every band, paired shots, pixel diff`, async ({
    page,
    browser,
  }) => {
    test.setTimeout(120_000);
    const mockup = await mockupPage(browser, width, fontsUrl);
    for (const p of [mockup, page]) await p.emulateMedia({ reducedMotion: 'reduce' });
    await mockup.goto(MOCKUP_URL);
    await openBuild(page, width);
    // the TTL pills count down on both; freeze both pages' text at the same value for the pixel comparison
    for (const p of [mockup, page])
      await p.evaluate(() => {
        const pill = document.getElementById('payTtlPill');
        const time = pill?.querySelector('time') ?? pill;
        if (time) time.textContent = time === pill ? '⏱ 23:41:18' : '23:41:18';
      });
    await settle(mockup);
    await settle(page);

    const full = (who: string) => `pay-${String(width)}-00-full-${who}.png`;
    await mockup.screenshot({ path: join(OUT, full('mockup')), fullPage: true });
    await page.screenshot({ path: join(OUT, full('build')), fullPage: true });
    if (width === 1440 || width === 390) keep('pay', full('mockup'), full('build'));

    const rows: (typeof summary)[string] = {};
    for (const [name, selectors] of SECTIONS) {
      const [a, b] = [await unionBox(mockup, selectors), await unionBox(page, selectors)];
      expect(a, `${name} in the mockup`).not.toBeNull();
      expect(b, `${name} in the build`).not.toBeNull();
      const shots: Buffer[] = [];
      if (a !== null)
        shots.push(
          await mockup.screenshot({
            path: join(OUT, `pay-${String(width)}-${name}-mockup.png`),
            fullPage: true,
            clip: a,
          }),
        );
      if (b !== null)
        shots.push(
          await page.screenshot({
            path: join(OUT, `pay-${String(width)}-${name}-build.png`),
            fullPage: true,
            clip: b,
          }),
        );
      const [one, two] = shots;
      const diff = one !== undefined && two !== undefined ? await pixelDiff(browser, one, two) : null;
      rows[name] = {
        mockup: a?.height ?? null,
        build: b?.height ?? null,
        delta: a && b ? b.height - a.height : null,
        diffPercent: diff?.percent ?? null,
      };
    }
    summary[String(width)] = rows;
    writeFileSync(join(OUT, 'pay-summary.json'), JSON.stringify(summary, null, 2));
    console.log(
      `pay. band heights at ${String(width)} px (mockup / build / delta / pixel diff % of the common area):`,
    );
    for (const [name, row] of Object.entries(rows))
      console.log(
        `  ${name.padEnd(16)} ${String(row.mockup).padStart(5)} ${String(row.build).padStart(5)} ${String(row.delta).padStart(5)} ${String(row.diffPercent).padStart(8)}`,
      );
    await mockup.context().close();
  });
}

/** The ids differ only where the port binds a COPY-U1 key (`pay-checkout-…`) or the stand-in names a field; the rest are the mockup's. */
interface Ids {
  readonly terms: string;
  readonly waiver: string;
  readonly guardianBox: string;
  readonly guardianName: string;
  readonly guardianEmail: string;
}
const MOCKUP_IDS: Ids = {
  terms: '#payConsentTerms',
  waiver: '#payConsentWaiver',
  guardianBox: '#payConsentGuardian',
  guardianName: '#payGuardianName',
  guardianEmail: '#payGuardianEmail',
};
const BUILD_IDS: Ids = {
  terms: '#pay-checkout-waiver-service_scope',
  waiver: '#pay-checkout-waiver-immediate_delivery',
  guardianBox: '#pay-checkout-guardian-checkbox',
  guardianName: '#pay-guardian-name',
  guardianEmail: '#pay-guardian-email',
};

/** The observable state of every scripted behaviour, read the same way from both pages. */
async function behaviour(page: Page, ids: Ids, build: boolean, shot: (name: string) => Promise<void>) {
  const state: Record<string, unknown> = {};
  const expanded = () =>
    page.locator('.acc-trigger').evaluateAll((all) => all.map((b) => b.getAttribute('aria-expanded')));
  const helper = () =>
    page.evaluate(() => {
      const el = document.getElementById('payForgivingHelper');
      return el !== null && !el.hidden && (el.textContent ?? '').trim() !== '';
    });
  const pulsing = (id: string) =>
    page.evaluate(
      (target) => document.getElementById(target)?.classList.contains('is-amber-pulse') ?? false,
      id,
    );

  // the reassurance accordion: the first row open on arrival; the third opens alone; a second tap closes it
  state['accordionInitial'] = await expanded();
  await page.locator('.acc-trigger').nth(2).click();
  state['accordionThird'] = await expanded();
  await page.locator('.acc-trigger').nth(2).click();
  state['accordionClosed'] = await expanded();
  await shot('accordion');

  // the language pill: RU, then back to EN
  await page.locator('.lang-btn[data-lang="ru"]').click();
  state['langRu'] = await page.evaluate(() => ({
    lang: document.documentElement.lang,
    active: document.querySelector('.lang-btn.is-active')?.getAttribute('data-lang'),
  }));
  await page.locator('.lang-btn[data-lang="en"]').click();
  await page.waitForTimeout(200);

  // Pay with nothing ticked: the calm helper and the amber pulse on the first confirmation
  await page.locator('#paySubmitBtn').click();
  state['missingTerms'] = { helper: await helper(), pulse: await pulsing('payConsentRow1') };
  await shot('missing-terms');
  await page.locator(ids.terms).check();
  await page.locator('#paySubmitBtn').click();
  state['missingWaiver'] = { helper: await helper(), pulse: await pulsing('payConsentRow2') };
  await page.locator(ids.waiver).check();

  // <18: the guardian name, then the email, then the authorisation, each pointed at
  await page.locator('#paySubmitBtn').click();
  state['missingGuardianName'] = {
    helper: await helper(),
    pulse: await pulsing('payGuardianCard'),
    focus: await page.locator(ids.guardianName).evaluate((el) => el === document.activeElement),
  };
  await page.locator(ids.guardianName).fill('Nigar Mammadova');
  await page.locator('#paySubmitBtn').click();
  state['missingGuardianEmail'] = await page
    .locator(ids.guardianEmail)
    .evaluate((el) => el === document.activeElement);
  await page.locator(ids.guardianEmail).fill('parent@example.com');
  await page.locator('#paySubmitBtn').click();
  state['missingGuardianBox'] = { helper: await helper(), pulse: await pulsing('payGuardianCard') };
  await page.locator(ids.guardianBox).check();

  // pay: the mockup's sample card is prefilled; the stand-in takes Stripe's published test card
  if (build) {
    await page.locator('#payCardNumber').fill('4242 4242 4242 4242');
    await page.locator('#payCardExp').fill('08 / 29');
    await page.locator('#payCardCvc').fill('842');
  }
  await page.locator('#paySubmitBtn').click();
  await expect(page.locator('#payOrderPaidView')).toBeVisible();
  await expect(page.locator('#parentPulseCard')).toBeVisible({ timeout: 15_000 });
  state['paid'] = await page.evaluate(() => ({
    hero: document.querySelector('.paid-hero-emerald') !== null,
    receiptRows: document.querySelectorAll('#paidReceiptBox .ledger-row').length,
    flowGone: document.querySelector('#payPreCheckoutFlow:not([hidden])') === null,
    pulseOptions: document.querySelectorAll('#pulseLayer1 .pulse-btn').length,
  }));
  await shot('paid');

  // the Parent Pulse: "Have a question" opens layer 2, a chip toggles, submit saves
  await page.locator('#pulseQuestionBtn').click();
  state['pulseLayer2'] = await page.locator('#pulseLayer2').isVisible();
  await page.locator('.pulse-chip').first().click();
  state['pulseChip'] = await page
    .locator('.pulse-chip')
    .first()
    .evaluate((el) => el.classList.contains('is-selected'));
  await shot('pulse-layer2');
  await page.locator('#pulseSubmitBtn').click();
  await expect(page.locator('#pulseSaved')).toBeVisible();
  state['pulseSaved'] = await page.evaluate(() => ({
    layer1: document.querySelector('#pulseLayer1:not([hidden])') !== null,
    layer2: document.querySelector('#pulseLayer2:not([hidden])') !== null,
  }));
  await shot('pulse-saved');
  return state;
}

/** The decline sheet: the mockup opens it from its QA button, the port from a declined test card (the QA button is not built). */
async function decline(page: Page, ids: Ids, build: boolean, shot: (name: string) => Promise<void>) {
  if (build) {
    await page.locator(ids.terms).check();
    await page.locator(ids.waiver).check();
    await page.locator(ids.guardianName).fill('Nigar Mammadova');
    await page.locator(ids.guardianEmail).fill('parent@example.com');
    await page.locator(ids.guardianBox).check();
    await page.locator('#payCardNumber').fill('4000 0000 0000 0002');
    await page.locator('#payCardExp').fill('08 / 29');
    await page.locator('#payCardCvc').fill('842');
    await page.locator('#paySubmitBtn').click();
  } else await page.locator('#paySimulateDeclineBtn').click();
  const sheet = page.locator('#payDeclineSheet');
  await expect(sheet).toBeVisible();
  const state: Record<string, unknown> = {
    open: await sheet.evaluate((el) => ({
      role: el.getAttribute('role'),
      modal: el.getAttribute('aria-modal'),
      actions: el.querySelectorAll('.sheet-actions > *').length,
      checks: el.querySelectorAll('.sheet-checks li').length > 0,
    })),
  };
  await shot('decline-sheet');
  await page.keyboard.press('Escape');
  await expect(sheet).toBeHidden();
  state['escapeCloses'] = true;
  return state;
}

for (const width of [1440, 390] as const) {
  test(`behaviour parity at ${String(width)} px (en, full motion): same states, paired shots`, async ({
    page,
    browser,
  }) => {
    test.setTimeout(120_000);
    const shooter = (p: Page, who: string) => async (name: string) => {
      await p.screenshot({ path: join(OUT, `pay-${String(width)}-motion-${name}-${who}.png`) });
    };
    const mockup = await mockupPage(browser, width, fontsUrl);
    await mockup.goto(MOCKUP_URL);
    const a = await behaviour(mockup, MOCKUP_IDS, false, shooter(mockup, 'mockup'));
    await openBuild(page, width);
    const b = await behaviour(page, BUILD_IDS, true, shooter(page, 'build'));
    console.log(
      `pay. behaviour at ${String(width)} px:\n mockup ${JSON.stringify(a)}\n build  ${JSON.stringify(b)}`,
    );
    expect(b).toEqual(a);

    await mockup.goto(MOCKUP_URL);
    const c = await decline(mockup, MOCKUP_IDS, false, shooter(mockup, 'mockup'));
    await page.goto('about:blank');
    await openBuild(page, width);
    const d = await decline(page, BUILD_IDS, true, shooter(page, 'build'));
    console.log(
      `pay. decline sheet at ${String(width)} px:\n mockup ${JSON.stringify(c)}\n build  ${JSON.stringify(d)}`,
    );
    expect(d).toEqual(c);
    await mockup.context().close();
  });
}
