// ADR-S-T7-09 in a real browser: every origin's real build, behind the edge, loads and runs under the CSP it is served with: zero violations.
// (The positive half of the matrix test; the negative control proves a violation WOULD be reported.)
import { expect, test, type Page } from '@playwright/test';
import { originUrl, type OriginName } from '../../support/edge.ts';
import { resetStubs } from '../../support/edge-stubs.ts';

async function watch(page: Page): Promise<() => string[]> {
  const found: string[] = [];
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      (window as unknown as { __v: string[] }).__v ??= [];
      (window as unknown as { __v: string[] }).__v.push(`${e.violatedDirective} ${e.blockedURI}`);
    });
  });
  page.on('console', (m) => {
    if (/Content Security Policy|Refused to/i.test(m.text())) found.push(m.text());
  });
  page.on('pageerror', (e) => found.push(`pageerror: ${e.message}`));
  return () => found;
}

const violations = (page: Page): Promise<string[]> =>
  page.evaluate(() => (window as unknown as { __v?: string[] }).__v ?? []);

test.beforeEach(resetStubs);

const PAGES: Array<[OriginName, string]> = [
  ['public', '/az/'],
  ['public', '/ru/'],
  ['public', '/en/'],
  ['public', '/en/legal/imprint/'],
  ['pay', '/p/CSP-TOKEN-1'],
  ['app', '/'],
  ['ops', '/'],
];

for (const [origin, path] of PAGES) {
  test(`${origin}. ${path}: loads under its CSP with zero violations`, async ({ page }) => {
    const problems = await watch(page);
    await page.goto(originUrl(origin, path), { waitUntil: 'load' });
    await page.waitForTimeout(500); // islands hydrate after load
    expect(await violations(page)).toEqual([]);
    expect(problems()).toEqual([]);
  });
}

test('control: an inline script that no pinned hash covers IS blocked and reported', async ({ page }) => {
  const problems = await watch(page);
  await page.goto(originUrl('public', '/az/'));
  await page.evaluate(() => {
    const s = document.createElement('script');
    s.textContent = 'window.__ran = true';
    document.head.append(s);
  });
  expect(await page.evaluate(() => (window as unknown as { __ran?: boolean }).__ran)).toBeUndefined();
  expect((await violations(page)).join()).toContain('script-src');
  expect(problems().join()).toContain('Content Security Policy');
});
