// ADR-S-T7-16 auto-guard: every test fails on a console error, an uncaught page error, a CSP violation, a request that leaves the page's
// own origin, or any client storage written before consent. Specs import `test`/`expect` from here, never from @playwright/test.
import AxeBuilder from '@axe-core/playwright';
import { test as base, expect, type Page } from '@playwright/test';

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
    page.on('request', (request) => {
      const origin = new URL(page.url() === 'about:blank' ? request.url() : page.url()).origin;
      if (!request.url().startsWith(origin) && !request.url().startsWith('data:'))
        problems.push(`off-origin request: ${request.url()}`);
    });
    await page.addInitScript(() => {
      window.__cspViolations = [];
      document.addEventListener('securitypolicyviolation', (event) => {
        window.__cspViolations?.push(`${event.violatedDirective} ${event.blockedURI || 'inline'}`);
      });
    });

    await use(page);

    if (page.url() !== 'about:blank') {
      const state = await page.evaluate(async () => ({
        csp: window.__cspViolations ?? [],
        storage: {
          localStorage: window.localStorage.length,
          sessionStorage: window.sessionStorage.length,
          cookie: document.cookie,
          indexedDB: (await window.indexedDB.databases()).length,
        },
      }));
      problems.push(...state.csp.map((v) => `CSP violation: ${v}`));
      expect(state.storage, 'no client storage before consent').toEqual({
        localStorage: 0,
        sessionStorage: 0,
        cookie: '',
        indexedDB: 0,
      });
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
