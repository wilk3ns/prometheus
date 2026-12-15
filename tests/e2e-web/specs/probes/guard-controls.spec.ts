// Failing controls of the ADR-S-T7-16 auto-guard (support/guard.ts): each test provokes one guarded event and is EXPECTED to fail
// (`test.fail`). If the guard stopped catching an event, that test would pass and Playwright would report it as an unexpected pass.
import { expect, test as unguarded, type Page } from '@playwright/test';
import {
  HTTPONLY_COOKIE_CONTROL_PATH,
  NO_CLIENT_STATE,
  installStorageTrap,
  unloadAndReadClientState,
} from '../../support/client-state.ts';
import { test, watchRequests } from '../../support/guard.ts';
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
    await page.goto(url(PORT.public, '/en/'));
    await page.evaluate(() => window.sessionStorage.setItem('guard', 'control'));
  });

  test('fails on storage written in a pagehide handler (seen only after a real unload)', async ({ page }) => {
    test.fail();
    await page.goto(url(PORT.public, '/en/'));
    await page.evaluate(() =>
      addEventListener('pagehide', () => window.sessionStorage.setItem('guard', 'pagehide')),
    );
  });

  test('fails on an HttpOnly cookie set by the server', async ({ page }) => {
    test.fail();
    await page.goto(url(PORT.public, '/en/'));
    await page.evaluate(async (path) => {
      await fetch(path);
    }, HTTPONLY_COOKIE_CONTROL_PATH);
  });

  // MED-A (R2 cycle 2): only navigations the harness issued are exempt. Both targets are reachable probe origins, so these fail only
  // because the guard caught them (not by accident, on an unreachable host).
  test('fails on an off-origin fetch', async ({ page }) => {
    test.fail();
    // a document without the probe CSP, so `connect-src 'self'` cannot be what catches it: the off-origin layer must
    await page.route(url(PORT.public, NO_CSP_PATH), (route) =>
      route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>no csp</title>' }),
    );
    await page.goto(url(PORT.public, NO_CSP_PATH));
    // the page-side outcome is irrelevant (and swallowed, so the control can only fail through the guard): the request left
    await page.evaluate(async (target) => {
      await fetch(target, { mode: 'no-cors' }).catch(() => undefined);
    }, url(PORT.app));
  });

  test('fails on an off-origin location.assign', async ({ page }) => {
    test.fail();
    await page.goto(url(PORT.public, '/en/'));
    await Promise.all([
      page.waitForURL(url(PORT.app)),
      page.evaluate((target) => location.assign(target), url(PORT.app)),
    ]);
  });

  test('fails on an undeclared HTTP error response', async ({ page }) => {
    test.fail();
    await page.goto(url(PORT.public, '/en/'));
    await page.evaluate(async () => {
      await fetch('/no-such-file');
    });
  });

  test('fails when a declared HTTP error never happens', async ({ page, expectHttpError }) => {
    test.fail();
    expectHttpError(404);
    await page.goto(url(PORT.public, '/en/'));
  });

  test('R3a NIT: a declaration for one resource does not absorb a same-status failure of another', async ({
    page,
    expectHttpError,
  }) => {
    test.fail();
    expectHttpError(404, '/declared-resource');
    await page.goto(url(PORT.public, '/en/'));
    await page.evaluate(async () => {
      await fetch('/no-such-file');
    });
    await page.waitForTimeout(100);
  });

  test('accepts a declared HTTP error of exactly the named resource', async ({ page, expectHttpError }) => {
    expectHttpError(404, '/no-such-file');
    await page.goto(url(PORT.public, '/en/'));
    await page.evaluate(async () => {
      await fetch('/no-such-file');
    });
    await page.waitForTimeout(100);
  });

  test('accepts exactly the declared HTTP error (no false positive)', async ({ page, expectHttpError }) => {
    expectHttpError(404);
    await page.goto(url(PORT.public, '/en/'));
    await page.evaluate(async () => {
      await fetch('/no-such-file');
    });
    await page.waitForTimeout(100);
  });

  // T7 M-B4: a declared connect-src refusal (the local edge has no upload origin) is consumed, console line included ...
  test('accepts exactly the declared CSP refusal (no false positive)', async ({
    page,
    expectCspViolation,
  }) => {
    expectCspViolation('connect-src', /^http:\/\/127\.0\.0\.1:9\/upload/);
    await page.goto(url(PORT.app));
    await page.evaluate(async () => {
      await fetch('http://127.0.0.1:9/upload', { method: 'PUT' }).catch(() => undefined);
    });
    await page.waitForTimeout(100);
  });

  // ... an undeclared one still fails, and so does a declaration the page never produced
  test('fails on a CSP refusal other than the declared one', async ({ page, expectCspViolation }) => {
    test.fail();
    expectCspViolation('connect-src', /^http:\/\/127\.0\.0\.1:9\/upload/);
    await page.goto(url(PORT.app));
    await page.evaluate(async () => {
      await fetch('http://127.0.0.1:9/upload', { method: 'PUT' }).catch(() => undefined);
      await fetch('http://127.0.0.1:9/elsewhere').catch(() => undefined);
    });
    await page.waitForTimeout(100);
  });

  test('fails on a declared CSP refusal that never happened', async ({ page, expectCspViolation }) => {
    test.fail();
    expectCspViolation('connect-src', /^http:\/\/127\.0\.0\.1:9\/upload/);
    await page.goto(url(PORT.app));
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

/** Routed by the controls only (never served): a document of the public probe origin without the probe CSP header. */
const NO_CSP_PATH = '/__guard-control/no-csp';

// MED-A evidence: the request watcher names exactly what it caught, so the `test.fail` controls above cannot pass for another reason.
unguarded.describe('request watcher evidence (support/guard.ts)', () => {
  const watched = (page: Page) => {
    const problems: string[] = [];
    const watch = watchRequests(page, problems);
    const goto = async (target: string) => {
      watch.expectNavigation(target);
      await page.goto(target);
    };
    return { problems, goto };
  };

  unguarded('names an off-origin fetch from a document without CSP', async ({ page }) => {
    const { problems, goto } = watched(page);
    await page.route(url(PORT.public, NO_CSP_PATH), (route) =>
      route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>no csp</title>' }),
    );
    await goto(url(PORT.public, NO_CSP_PATH));
    await page.evaluate(
      async (target) => {
        await fetch(target, { mode: 'no-cors' }).catch(() => undefined);
      },
      url(PORT.app, '/'),
    );
    expect(problems).toEqual([`off-origin request: ${url(PORT.app, '/')}`]);
  });

  unguarded(
    'names a script navigation to another origin, and exempts a harness goto only once',
    async ({ page }) => {
      const { problems, goto } = watched(page);
      await goto(url(PORT.public, '/en/'));
      await goto(url(PORT.app)); // issued by the harness: exempt
      expect(problems).toEqual([]);
      await goto(url(PORT.public, '/en/'));
      await Promise.all([
        page.waitForURL(url(PORT.app)),
        page.evaluate((target) => location.assign(target), url(PORT.app)), // the same URL again, now from script: not exempt
      ]);
      expect(problems).toEqual([`off-origin navigation: ${url(PORT.app)}`]);
    },
  );

  unguarded('lets a same-origin script navigation through (no false positive)', async ({ page }) => {
    const { problems, goto } = watched(page);
    await goto(url(PORT.public, '/en/'));
    await Promise.all([
      page.waitForURL(url(PORT.public, '/az/')),
      page.evaluate(() => location.assign('/az/')),
    ]);
    expect(problems).toEqual([]);
  });
});

// HIGH-1 (R2 cycle 1): the client-state evidence itself, asserted directly so each control proves the exact layer that must see it
// (a `test.fail` above passes on any failure; these name what was caught).
unguarded.describe('client-state evidence (support/client-state.ts)', () => {
  const open = async (page: Page, port: number): Promise<string[]> => {
    const reported = await installStorageTrap(page);
    // the public root is a redirect document: load a real page, so an evaluate never races the meta refresh
    await page.goto(port === PORT.public ? url(port, '/en/') : url(port));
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

  unguarded(
    'NIT-A: reads back an earlier origin the test left (property-assignment write)',
    async ({ page }) => {
      const reported = await open(page, PORT.public);
      await page.evaluate(() => {
        window.localStorage['guard'] = 'control';
      });
      await page.goto(url(PORT.app));
      // failing control: reading only the final origin misses it
      expect((await unloadAndReadClientState(page, reported)).localStorage).toBe(0);
      await page.goto(url(PORT.app));
      const both = await unloadAndReadClientState(page, reported, [
        new URL(url(PORT.public, '/en/')).origin,
        new URL(url(PORT.app)).origin,
      ]);
      expect(both.localStorage).toBe(1);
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
    expect(state.cookies.map((c) => `${c.name}@${c.domain}`)).toEqual(['guard_control@127.0.0.1']);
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
      expect(state).toMatchObject({ indexedDB: 1, caches: 1, opfsEntries: 1 });
      expect(state.cookies.map((c) => `${c.name}@${c.domain}`)).toEqual(['guard@127.0.0.1']);
      // each write is tagged with the origin of the frame that made it (ADR-S-T7-21 (b)) and the key it names (R3a MED), never a value
      const app = new URL(url(PORT.app)).origin;
      expect(state.writes).toEqual(
        expect.arrayContaining(
          [
            'document.cookie= "guard"',
            'indexedDB.open "guard"',
            'caches.open "guard"',
            'navigator.storage.getDirectory',
            'serviceWorker.register',
          ].map((api) => `${api} @ ${app}`),
        ),
      );
      expect(state.writes.join('\n')).not.toContain('guard=1');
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
