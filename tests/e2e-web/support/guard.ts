// ADR-S-T7-16 auto-guard: every test fails on a console error, an uncaught page error, a CSP violation, a request that leaves the page's
// own origin, or any client storage written before consent (support/client-state.ts: a write trap from the first byte, then a real unload
// and a fresh read of the origin, cookies through the browser context so HttpOnly ones count). Specs import `test`/`expect` from here,
// never from @playwright/test.
import AxeBuilder from '@axe-core/playwright';
import { test as base, expect, type Page } from '@playwright/test';
import { NO_CLIENT_STATE, installStorageTrap, unloadAndReadClientState } from './client-state.ts';

interface Guard {
  /** Run axe (WCAG 2.1 A/AA) on the current page state and expect zero violations. */
  readonly axe: (page: Page) => Promise<void>;
}

declare global {
  interface Window {
    __cspViolations?: string[];
  }
}

export const test = base.extend<Guard>({
  page: async ({ page }, use) => {
    const problems: string[] = [];
    page.on('console', (message) => {
      if (message.type() === 'error') problems.push(`console.error: ${message.text()}`);
    });
    page.on('pageerror', (error) => problems.push(`pageerror: ${error.message}`));
    // the origin of the last committed document: a request an unloading page sends (a keepalive beacon) is still judged against it
    let origin: string | undefined;
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame() && /^https?:/.test(frame.url())) origin = new URL(frame.url()).origin;
    });
    page.on('request', (request) => {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) return; // the test's own goto
      const url = request.url();
      if (url.startsWith('data:')) return;
      if (origin === undefined || new URL(url).origin !== origin) problems.push(`off-origin request: ${url}`);
    });
    await page.addInitScript(() => {
      window.__cspViolations = [];
      document.addEventListener('securitypolicyviolation', (event) => {
        window.__cspViolations?.push(`${event.violatedDirective} ${event.blockedURI || 'inline'}`);
      });
    });

    const reported = await installStorageTrap(page);

    await use(page);

    if (page.url() !== 'about:blank' && !page.isClosed()) {
      const csp = await page.evaluate(() => window.__cspViolations ?? []);
      problems.push(...csp.map((v) => `CSP violation: ${v}`));
      const state = await unloadAndReadClientState(page, reported);
      expect(state, 'no client storage before consent (also after unload)').toEqual(NO_CLIENT_STATE);
    }
    expect(problems, 'guarded page events').toEqual([]);
  },
  // Playwright requires an object pattern for the fixture argument, even when the fixture depends on nothing
  // eslint-disable-next-line no-empty-pattern
  axe: async ({}, use) => {
    await use(async (page) => {
      const results = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
        .analyze();
      expect(results.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
    });
  },
});

export { expect };
