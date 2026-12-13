// Failing controls of the ADR-S-T7-16 auto-guard (support/guard.ts): each test provokes one guarded event and is EXPECTED to fail
// (`test.fail`). If the guard stopped catching an event, that test would pass and Playwright would report it as an unexpected pass.
import { test } from '../../support/guard.ts';
import { PORT, url } from '../../support/ports.ts';

test.describe('auto-guard controls', () => {
  test('fails on a console error', async ({ page }) => {
    test.fail();
    await page.goto(url(PORT.app));
    await page.evaluate(() => console.error('guard control'));
  });

  test('fails on an uncaught page error', async ({ page }) => {
    test.fail();
    await page.goto(url(PORT.app));
    await page.evaluate(() =>
      setTimeout(() => {
        throw new Error('guard control');
      }, 0),
    );
    await page.waitForTimeout(100);
  });

  test('fails on client storage written before consent', async ({ page }) => {
    test.fail();
    await page.goto(url(PORT.public));
    await page.evaluate(() => window.sessionStorage.setItem('guard', 'control'));
  });

  test('fails on a CSP violation', async ({ page }) => {
    test.fail();
    await page.goto(url(PORT.app));
    // an inline style element is blocked by `style-src 'self'`; the guard must report the violation
    await page.evaluate(() => {
      const style = document.createElement('style');
      style.textContent = 'body{}';
      document.head.append(style);
    });
    await page.waitForTimeout(100);
  });
});
