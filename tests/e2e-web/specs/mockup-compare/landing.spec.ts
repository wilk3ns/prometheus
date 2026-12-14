// T7 M-A1R visual proof (founder directive 2026-12-14): the founder's mockup (vault mockup/, served read-only from PROMETHEUS_VAULT_DIR)
// and the production build of the landing (dist/client, under the public CSP and the auto-guard), side by side in en at 1440, 1024, 768
// and 390 px: full page plus band by band, paired screenshots in test-results/mockup-compare/ (never committed), the band geometry of
// both in summary.json, and the scripted behaviour (hero chat, logo rotation, dual tabs, How-it-works tabs/accordion, FAQ, pricing deal,
// mobile drawer) exercised in both with the resulting states compared. Both pages render the same self-hosted faces: the mockup's Google
// Fonts request is answered with the build's own woff2 files (no third-party request leaves the machine). Static shots use
// prefers-reduced-motion, which both implement as the calm, deterministic variant.
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import type { Browser, Page } from '@playwright/test';
import { expect, test } from '../../support/guard.ts';
import { keep } from '../../support/mockup-compare.ts';
import { PORT, url } from '../../support/ports.ts';

const VAULT = process.env['PROMETHEUS_VAULT_DIR'];
const MOCKUP_DIR = VAULT === undefined ? '' : resolve(VAULT, 'mockup');
const AVAILABLE = VAULT !== undefined && existsSync(join(MOCKUP_DIR, 'index.html'));
const HERE = import.meta.dirname;
const OUT = join(HERE, '../../test-results/mockup-compare');
const BUILD_ASSETS = join(HERE, '../../../../apps/web-public/dist/client/_astro');
const FONTS_CSS = join(HERE, '../../../../packages/ui-tokens/src/css/fonts.css');
const WIDTHS = [1440, 1024, 768, 390] as const;

test.skip(!AVAILABLE, 'needs PROMETHEUS_VAULT_DIR (the vault holds mockup/; this repo and CI do not)');

/** The mockup's bands, matched by the mockup's own selectors (the build keeps every class name). */
const SECTIONS: readonly (readonly [string, readonly string[]])[] = [
  ['01-header-hero', ['.site-header', '.band-hero']],
  ['02-dual-state', ['.band-blush']],
  ['03-how-it-works', ['#how-it-works']],
  ['04-control', ['.band-control']],
  ['05-proof', ['.band-obsidian']],
  ['06-pricing', ['#pricing']],
  ['07-faq', ['#faq']],
  ['08-coming-soon', ['.band-coming']],
  ['09-closing-cta', ['#closingCta']],
  ['10-footer', ['.site-footer']],
];

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

/** The T2 unit price of the recorded `T1,T2,T3` quote as the landing prints a whole-euro figure (`€65`). */
function recordedT2Figure(): string {
  const recorded = JSON.parse(
    readFileSync(join(HERE, '../../support/fixtures/price-quote.json'), 'utf8'),
  ) as Record<string, { lines: { pricing_tier: string; unit_price_eur_cents: number }[] }>;
  const line = recorded['T1,T2,T3']?.lines.find((l) => l.pricing_tier === 'T2');
  if (line === undefined) throw new Error('recorded quote T1,T2,T3 has no T2 line');
  return `€${String(line.unit_price_eur_cents / 100)}`;
}

/** The ui-tokens @font-face rules, pointed at the build's hashed woff2 files (served same-origin under /__fonts/). */
function fontsCss(): string {
  const built = readdirSync(BUILD_ASSETS).filter((name) => name.endsWith('.woff2'));
  return readFileSync(FONTS_CSS, 'utf8').replace(
    /url\('[^']*\/([\w-]+)\.woff2'\)/g,
    (_match, stem: string) => {
      const file = built.find((name) => name.startsWith(`${stem}.`));
      if (file === undefined) throw new Error(`no built font for ${stem} (run pnpm build)`);
      return `url('/__fonts/${file}')`;
    },
  );
}

let server: Server | undefined;

test.beforeAll(async () => {
  if (!AVAILABLE) return;
  mkdirSync(OUT, { recursive: true });
  const css = fontsCss();
  server = createServer((request, response) => {
    const path = decodeURIComponent(new URL(request.url ?? '/', 'http://mockup').pathname);
    if (request.method !== 'GET') return void response.writeHead(405).end();
    if (path === '/__fonts.css')
      return void response.writeHead(200, { 'Content-Type': TYPES['.css'] }).end(css);
    const [root, rest] = path.startsWith('/__fonts/') ? [BUILD_ASSETS, path.slice(8)] : [MOCKUP_DIR, path];
    const file = normalize(join(root, rest === '/' ? 'index.html' : rest));
    if (!file.startsWith(resolve(root) + sep) || !existsSync(file) || statSync(file).isDirectory())
      return void response.writeHead(404).end();
    response
      .writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream' })
      .end(readFileSync(file));
  });
  await new Promise<void>((done) => server?.listen(PORT.mockup, '127.0.0.1', done));
});

test.afterAll(async () => {
  await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
});

async function mockupPage(browser: Browser, width: number): Promise<Page> {
  const context = await browser.newContext({ viewport: { width, height: 900 } });
  const page = await context.newPage();
  // the mockup's Google Fonts stylesheet -> the same self-hosted faces the build uses; nothing leaves the machine
  await page.route(/^https:\/\/fonts\.(googleapis|gstatic)\.com\//, (route) =>
    route.request().url().includes('googleapis')
      ? route.fulfill({ status: 302, headers: { location: url(PORT.mockup, '/__fonts.css') } })
      : route.abort(),
  );
  return page;
}

/** Loads, lets every lazy image arrive, waits for fonts, and returns to the top. */
async function settle(page: Page): Promise<void> {
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(async () => {
    for (let y = 0; y < document.documentElement.scrollHeight; y += window.innerHeight / 2) {
      window.scrollTo(0, y);
      await new Promise((r) => setTimeout(r, 40));
    }
    await Promise.all(
      [...document.images].filter((img) => !img.complete).map((img) => img.decode().catch(() => undefined)),
    );
    window.scrollTo(0, 0);
  });
  await page.waitForTimeout(400);
}

interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** The page-relative union box of the first match of each selector. */
const unionBox = (page: Page, selectors: readonly string[]): Promise<Box | null> =>
  page.evaluate((list) => {
    const rects = list
      .map((s) => document.querySelector(s)?.getBoundingClientRect())
      .filter((r): r is DOMRect => r !== undefined && r.height > 0);
    if (rects.length === 0) return null;
    const top = Math.min(...rects.map((r) => r.top)) + window.scrollY;
    const bottom = Math.max(...rects.map((r) => r.bottom)) + window.scrollY;
    return {
      x: 0,
      y: Math.round(top),
      width: document.documentElement.clientWidth,
      height: Math.round(bottom - top),
    };
  }, selectors);

const summary: Record<
  string,
  Record<string, { mockup: number | null; build: number | null; delta: number | null }>
> = {};

for (const width of WIDTHS) {
  test(`static parity at ${String(width)} px (en, reduced motion): every band, paired shots`, async ({
    page,
    browser,
  }) => {
    test.setTimeout(120_000);
    const mockup = await mockupPage(browser, width);
    await page.setViewportSize({ width, height: 900 });
    for (const p of [mockup, page]) await p.emulateMedia({ reducedMotion: 'reduce' });
    await mockup.goto(url(PORT.mockup, '/index.html'));
    // scrolling for lazy images is interaction: landing_engaged_10s may fire on a slow run; no API behind this static server
    await page.route(url(PORT.public, '/api/v1/telemetry/events'), (route) => route.fulfill({ status: 204 }));
    await page.goto(url(PORT.public, '/en/'));
    await settle(mockup);
    await settle(page);

    await mockup.screenshot({ path: join(OUT, `${String(width)}-00-full-mockup.png`), fullPage: true });
    await page.screenshot({ path: join(OUT, `${String(width)}-00-full-build.png`), fullPage: true });
    // the coordinator's copy of the full-page pair (test-results/ is cleared by the next Playwright run)
    if (width === 1440 || width === 390)
      keep('landing', `${String(width)}-00-full-mockup.png`, `${String(width)}-00-full-build.png`);

    const rows: Record<string, { mockup: number | null; build: number | null; delta: number | null }> = {};
    for (const [name, selectors] of SECTIONS) {
      const [a, b] = [await unionBox(mockup, selectors), await unionBox(page, selectors)];
      expect(a, `${name} in the mockup`).not.toBeNull();
      expect(b, `${name} in the build`).not.toBeNull();
      if (a !== null)
        await mockup.screenshot({
          path: join(OUT, `${String(width)}-${name}-mockup.png`),
          fullPage: true,
          clip: a,
        });
      if (b !== null)
        await page.screenshot({
          path: join(OUT, `${String(width)}-${name}-build.png`),
          fullPage: true,
          clip: b,
        });
      rows[name] = {
        mockup: a?.height ?? null,
        build: b?.height ?? null,
        delta: a && b ? b.height - a.height : null,
      };
    }
    summary[String(width)] = rows;
    writeFileSync(join(OUT, 'summary.json'), JSON.stringify(summary, null, 2));
    console.log(`band heights at ${String(width)} px (mockup / build / delta):`);
    for (const [name, row] of Object.entries(rows))
      console.log(
        `  ${name.padEnd(18)} ${String(row.mockup).padStart(5)} ${String(row.build).padStart(5)} ${String(row.delta).padStart(5)}`,
      );
    await mockup.context().close();
  });
}

/** The observable state of every scripted behaviour, read the same way from both pages. */
async function behaviour(page: Page, width: number, shot: (name: string) => Promise<void>) {
  const state: Record<string, unknown> = {};
  const has = (selector: string, cls: string) =>
    page
      .locator(selector)
      .first()
      .evaluate((el, c) => el.classList.contains(c), cls);

  // hero chat: typing, then the agent bubble (1.22 s), then the student's reply (2.35 s); the build runs it while on screen
  await page.locator('#heroChatStack').scrollIntoViewIfNeeded();
  await page.waitForTimeout(3000);
  state['heroChat'] = [
    await has('#heroAgentBubble', 'is-visible'),
    await has('#heroUserBubble', 'is-visible'),
  ];
  // logo strip: the first swap (slot 0, 2.1 s after the strip is on screen: the build pauses it off-screen, a PORT change) has happened
  await page.locator('#uniLogoGrid').scrollIntoViewIfNeeded();
  await expect
    .poll(
      () =>
        page
          .locator('.uni-slot[data-slot="0"] .uni-slide.is-active')
          .evaluate((el) => el.getAttribute('title')),
      { timeout: 6000 },
    )
    .toBe('Sapienza Università di Roma');
  state['logoSwap'] = true;

  // dual state: "Ready to apply"
  await page.locator('[data-dual-state="ready"]').scrollIntoViewIfNeeded();
  await page.locator('[data-dual-state="ready"]').click();
  await page.waitForTimeout(500);
  state['dual'] = await page.evaluate(() => ({
    title: document.querySelector('.dual-h2')?.textContent?.trim(),
    degree: document.querySelector('.match-degree')?.textContent?.trim(),
    // inline-flex: the whitespace between its two spans never renders. The DESIGN is compared (same slot, same words around the
    // figure); the figure itself is a server price slot (R4a c2 H-2) and legitimately differs from the mockup's sample (€72 Option C
    // vs the recorded Founding Beta quote), so it is read out separately and pinned to the recorded quote by the test
    fee: document
      .querySelector('.match-fee')
      ?.textContent?.replace(/\s+/g, '')
      .replace(/€\d[\d.,]*/g, '€#'),
    feeFigure: /€\d[\d.,]*/.exec(document.querySelector('.match-fee')?.textContent ?? '')?.[0] ?? null,
    seal: document.querySelector('.match-uni-logo')?.classList.contains('is-seal'),
    selected: document
      .querySelector('[data-dual-state][aria-selected="true"]')
      ?.getAttribute('data-dual-state'),
  }));
  await shot('dual-ready');

  // How it works: step 3 by click; on desktop also hover intent and arrow keys
  await page.locator('#how-it-works').scrollIntoViewIfNeeded();
  await page.locator('[data-step-trigger="2"]').click();
  await page.waitForTimeout(450);
  state['howClick'] = await page.evaluate(() => ({
    counter: document.getElementById('howStepCounter')?.textContent,
    slot: document.querySelector('.how-step.is-active')?.getAttribute('data-step-slot'),
    panel: document.querySelector('.how-stage-panel.is-active')?.id,
    expanded: document.querySelector('[data-step-trigger="2"]')?.getAttribute('aria-expanded'),
    railMoved: (document.getElementById('stepsRailActive')?.style.transform ?? '') !== 'translateX(0px)',
  }));
  await shot('how-step-3');
  if (width > 760) {
    await page.locator('[data-step-slot="1"]').hover();
    await page.waitForTimeout(200);
    state['howHover'] = await page.locator('.how-step.is-active').getAttribute('data-step-slot');
    await page.locator('[data-step-trigger="1"]').focus();
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(100);
    state['howKeys'] = await page.evaluate(() => document.activeElement?.getAttribute('data-step-trigger'));
  }

  // FAQ: the first question opens
  await page.locator('#faq .faq-summary').first().click();
  state['faq'] = await page
    .locator('#faq .faq-item')
    .first()
    .evaluate((el) => (el as HTMLDetailsElement).open);
  await shot('faq-open');

  // pricing deck is dealt once on screen
  await page.locator('#pricingCluster').scrollIntoViewIfNeeded();
  await page.waitForTimeout(900);
  state['pricing'] = await has('#pricingCluster', 'is-dealt');
  await shot('pricing-dealt');

  // mobile drawer
  if (width <= 760) {
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.locator('#mobileMenuOpen').click();
    await page.waitForTimeout(200);
    state['drawerOpen'] = await page.locator('#mobileDrawer').isVisible();
    await shot('drawer-open');
    await page.keyboard.press('Escape');
    state['drawerClosed'] = await page.locator('#mobileDrawer').isHidden();
  }
  return state;
}

for (const width of [1440, 390] as const) {
  test(`behaviour parity at ${String(width)} px (en, full motion): same states, paired shots`, async ({
    page,
    browser,
  }) => {
    test.setTimeout(120_000);
    const mockup = await mockupPage(browser, width);
    await page.setViewportSize({ width, height: 900 });
    const shooter = (p: Page, who: string) => async (name: string) => {
      await p.screenshot({ path: join(OUT, `${String(width)}-motion-${name}-${who}.png`) });
    };
    // one page at a time, each timed from its own load (the hero chat and the logo strip run on clocks)
    await mockup.goto(url(PORT.mockup, '/index.html'));
    const a = await behaviour(mockup, width, shooter(mockup, 'mockup'));
    // the build's landing_engaged_10s fires after 10 s of interaction (working as designed); no API behind this static server
    await page.route(url(PORT.public, '/api/v1/telemetry/events'), (route) => route.fulfill({ status: 204 }));
    await page.goto(url(PORT.public, '/en/'));
    const b = await behaviour(page, width, shooter(page, 'build'));
    console.log(
      `behaviour at ${String(width)} px:\n mockup ${JSON.stringify(a)}\n build  ${JSON.stringify(b)}`,
    );
    // the hero "ready" fee is the T2 unit price of the recorded quote (the static server replays support/fixtures/price-quote.json)
    const dualA = a['dual'] as { feeFigure?: string | null };
    const dualB = b['dual'] as { feeFigure?: string | null };
    expect(dualA.feeFigure).toMatch(/^€\d+$/);
    expect(dualB.feeFigure).toBe(recordedT2Figure());
    delete dualA.feeFigure;
    delete dualB.feeFigure;
    expect(b).toEqual(a);
    await mockup.context().close();
  });
}
