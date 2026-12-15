// P-2 (ADR-S-T7-09): Astro + Preact islands hydrate under `script-src 'self'` / `style-src 'self'` plus the pinned sha256 sources of
// Astro's inline runtime (apps/web-public/csp/inline-hashes.json), never 'unsafe-inline'. The negative control serves the same build
// without the hashes and must show the policy really blocks them.
import { test as unguarded } from '@playwright/test';
import { expect, test } from '../../support/guard.ts';
import { PORT, url } from '../../support/ports.ts';

const DIRECTIVES = ['load', 'idle', 'visible'] as const;

test.describe('P-2 web-public islands', () => {
  test('hydrate on every directive with the pinned hashes', async ({ page, axe }) => {
    await page.goto(url(PORT.publicProbe, '/__probes/islands/'));
    for (const name of DIRECTIVES) {
      const island = page.locator(`[data-probe="${name}"]`);
      await island.scrollIntoViewIfNeeded();
      await expect(async () => {
        await island.click();
        await expect(island).toHaveAttribute('aria-pressed', 'true', { timeout: 500 });
      }).toPass({ timeout: 10_000 });
    }
    await axe(page);
  });

  test('switch the az page to Inter (script switching, ADR-11.2)', async ({ page }) => {
    await page.goto(url(PORT.publicProbe, '/__probes/islands/'));
    await expect(page.locator('html')).toHaveAttribute('lang', 'az');
    // T7 M-A3R: the page sits on the ported landing sheet, which switches the BODY's family by html[lang] (mockup styles.css)
    const family = await page.evaluate(() => getComputedStyle(document.body).fontFamily);
    expect(family.split(',')[0]?.trim()).toBe('Inter');
  });

  test('production index ships no inline script or style at all', async ({ page, axe }) => {
    // the en landing (the bare root is the az redirect document since M-A1)
    await page.goto(url(PORT.public, '/en/'));
    await expect(page.locator('script:not([src])')).toHaveCount(0);
    await expect(page.locator('style')).toHaveCount(0);
    // the landing (ported mockup) sets its faces on <body>
    const family = await page.evaluate(() => getComputedStyle(document.body).fontFamily);
    expect(family.split(',')[0]?.trim().replaceAll('"', '')).toBe('Plus Jakarta Sans');
    // audited as read: the pricing deck waits half-faded until a reader reaches it (mockup scroll deal)
    await page.locator('#pricingCluster').scrollIntoViewIfNeeded();
    await expect(page.locator('#pricingCluster')).toHaveClass(/is-dealt/);
    await page.waitForTimeout(900);
    await axe(page);
  });
});

// deliberately unguarded: this control exists to produce CSP violations
unguarded('P-2 negative control: without the hashes the policy blocks every island', async ({ page }) => {
  const blocked: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error' && message.text().includes('Content Security Policy'))
      blocked.push(message.text());
  });
  await page.goto(url(PORT.publicProbeUnhashed, '/__probes/islands/'));
  for (const name of DIRECTIVES) {
    const island = page.locator(`[data-probe="${name}"]`);
    await island.scrollIntoViewIfNeeded();
    await island.click();
    await expect(island).toHaveAttribute('aria-pressed', 'false');
  }
  // 4 inline scripts (island runtime + load/idle/visible directives) and 1 inline style, each named by its pinned hash
  expect(blocked).toHaveLength(5);
});
