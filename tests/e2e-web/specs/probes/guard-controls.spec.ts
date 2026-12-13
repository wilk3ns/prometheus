// Failing controls of the ADR-S-T7-16 auto-guard (support/guard.ts): each test provokes one guarded event and is EXPECTED to fail
// (`test.fail`). If the guard stopped catching an event, that test would pass and Playwright would report it as an unexpected pass.
import { expect, test as unguarded, type Page } from '@playwright/test';
import {
  HTTPONLY_COOKIE_CONTROL_PATH,
  NO_CLIENT_STATE,
  installStorageTrap,
  unloadAndReadClientState,
} from '../../support/client-state.ts';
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

  test('fails on storage written in a pagehide handler (seen only after a real unload)', async ({ page }) => {
    test.fail();
    await page.goto(url(PORT.public));
    await page.evaluate(() =>
      addEventListener('pagehide', () => window.sessionStorage.setItem('guard', 'pagehide')),
    );
  });

  test('fails on an HttpOnly cookie set by the server', async ({ page }) => {
    test.fail();
    await page.goto(url(PORT.public));
    await page.evaluate(async (path) => {
      await fetch(path);
    }, HTTPONLY_COOKIE_CONTROL_PATH);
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

// HIGH-1 (R2 cycle 1): the client-state evidence itself, asserted directly so each control proves the exact layer that must see it
// (a `test.fail` above passes on any failure; these name what was caught).
unguarded.describe('client-state evidence (support/client-state.ts)', () => {
  const open = async (page: Page, port: number): Promise<string[]> => {
    const reported = await installStorageTrap(page);
    await page.goto(url(port));
    return reported;
  };

  unguarded(
    'sees a sessionStorage write made in a pagehide handler, after the real unload',
    async ({ page }) => {
      const reported = await open(page, PORT.public);
      await page.evaluate(() =>
        addEventListener('pagehide', () => window.sessionStorage.setItem('guard', 'pagehide')),
      );
      // nothing is stored while the page is alive: a guard that only sampled here would pass
      expect(await page.evaluate(() => window.sessionStorage.length)).toBe(0);
      // the trap's binding does not get out of a document that is unloading (measured in Chromium): the post-unload read is the layer
      // that must catch this one
      expect((await unloadAndReadClientState(page, reported)).sessionStorage).toBe(1);
    },
  );

  unguarded('sees a property-assignment write that bypasses setItem', async ({ page }) => {
    const reported = await open(page, PORT.app);
    await page.evaluate(() => {
      window.localStorage['guard'] = 'control';
    });
    expect((await unloadAndReadClientState(page, reported)).localStorage).toBe(1);
  });

  unguarded('sees an HttpOnly cookie that document.cookie cannot', async ({ page }) => {
    const reported = await open(page, PORT.public);
    await page.evaluate(async (path) => {
      await fetch(path);
    }, HTTPONLY_COOKIE_CONTROL_PATH);
    expect(await page.evaluate(() => document.cookie)).toBe('');
    const state = await unloadAndReadClientState(page, reported);
    expect(state.cookies).toEqual(['guard_control@127.0.0.1']);
  });

  unguarded(
    'sees a script cookie, IndexedDB, Cache API, OPFS and a service worker registration',
    async ({ page }) => {
      const reported = await open(page, PORT.app);
      await page.evaluate(async () => {
        document.cookie = 'guard=1; Path=/';
        await new Promise<void>((resolve, reject) => {
          const request = window.indexedDB.open('guard');
          request.onsuccess = () => {
            request.result.close();
            resolve();
          };
          request.onerror = () => reject(new Error('indexedDB'));
        });
        await window.caches.open('guard');
        const directory = await navigator.storage.getDirectory();
        await directory.getFileHandle('guard', { create: true });
        await navigator.serviceWorker.register('/no-such-worker.js').catch(() => undefined);
      });
      const state = await unloadAndReadClientState(page, reported);
      expect(state).toMatchObject({ indexedDB: 1, caches: 1, opfsEntries: 1, cookies: ['guard@127.0.0.1'] });
      expect(state.writes).toEqual(
        expect.arrayContaining([
          'document.cookie=',
          'indexedDB.open',
          'caches.open',
          'navigator.storage.getDirectory',
          'serviceWorker.register',
        ]),
      );
    },
  );

  unguarded(
    'reports nothing for a page that stores nothing (the guard has no false positive)',
    async ({ page }) => {
      const reported = await open(page, PORT.public);
      expect(await unloadAndReadClientState(page, reported)).toEqual(NO_CLIENT_STATE);
    },
  );
});
