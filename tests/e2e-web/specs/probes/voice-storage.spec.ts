// ADR-S-T7-24 runtime storage guard (T7 M-B2): the PRODUCTION voice adapter (apps/web-app/dist, `@elevenlabs/client` + its inlined
// livekit-client `loglevel`) is loaded and started with a dummy conversation token on the app. origin, under the strict app CSP, and the
// origin's client state must stay exactly as it was: localStorage, sessionStorage, document.cookie and the browser context's cookies,
// IndexedDB. The auto-guard (support/guard.ts) traps every write from the first byte and re-reads the origin after a real unload; the
// spec also snapshots before and after itself. Failing control: the same flow with `loglevel:livekit` injected (what a `setLogLevel`
// call would persist) must fail.
//
// No vendor is reached: the page's off-origin WebSocket / fetch / RTCPeerConnection are refused in the page before any request exists
// (the SDK's connection attempt fails at once and the adapter settles `unavailable`), so the guard's off-origin rule stays strict.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test } from '../../support/guard.ts';
import { PORT, url } from '../../support/ports.ts';

const ASSETS = join(import.meta.dirname, '../../../../apps/web-app/dist/assets');
const voiceChunk = (): string | undefined => readdirSync(ASSETS).find((f) => /^voice-[\w-]+\.js$/.test(f));

interface Snapshot {
  readonly local: readonly string[];
  readonly session: readonly string[];
  readonly cookie: string;
  readonly idb: readonly string[];
}

const snapshot = (page: Page): Promise<Snapshot> =>
  page.evaluate(async () => ({
    local: Object.keys(localStorage).sort(),
    session: Object.keys(sessionStorage).sort(),
    cookie: document.cookie,
    idb: (await indexedDB.databases()).map((d) => d.name ?? '').sort(),
  }));

/** Loads the voice chunk the production build emitted and runs `prodVoice.start` with a dummy token; resolves with its outcome. */
async function runVoice(page: Page, chunk: string, inject: boolean): Promise<string> {
  await page.addInitScript(() => {
    const same = (target: string | URL): boolean =>
      new URL(String(target), location.href).origin === location.origin;
    const NativeWebSocket = window.WebSocket;
    window.WebSocket = class extends NativeWebSocket {
      constructor(target: string | URL, protocols?: string | string[]) {
        if (!same(target)) throw new DOMException('vendor network refused in the probe', 'SecurityError');
        super(target, protocols);
      }
    };
    const nativeFetch = window.fetch.bind(window);
    window.fetch = (input, init) =>
      same(input instanceof Request ? input.url : input)
        ? nativeFetch(input, init)
        : Promise.reject(new TypeError('vendor network refused in the probe'));
    window.RTCPeerConnection = class {
      constructor() {
        throw new DOMException('media refused in the probe', 'NotAllowedError');
      }
    } as unknown as typeof RTCPeerConnection;
  });
  await page.goto(url(PORT.app, '/sign-in'));
  await expect(page.locator('#signInTitle')).toBeVisible();
  const before = await snapshot(page);
  expect(before).toEqual({ local: [], session: [], cookie: '', idb: [] });
  const outcome = await page.evaluate(
    async ({ path, inject }) => {
      if (inject) localStorage.setItem('loglevel:livekit', 'DEBUG');
      const mod = (await import(path)) as Record<string, unknown>;
      const port = Object.values(mod).find(
        (v): v is { start: (...args: unknown[]) => Promise<unknown> } =>
          typeof v === 'object' && v !== null && typeof (v as { start?: unknown }).start === 'function',
      );
      if (port === undefined) return 'no VoiceClientPort export';
      try {
        await port.start(`dummy.${'0'.repeat(40)}`, () => undefined, { locale: 'en', greeting: '' });
        return 'started';
      } catch (error) {
        return error instanceof Error ? error.name : 'rejected';
      }
    },
    { path: `/assets/${chunk}`, inject },
  );
  expect(await snapshot(page)).toEqual(before);
  return outcome;
}

test.describe('ADR-S-T7-24: the production voice adapter leaves no client state', () => {
  const chunk = voiceChunk();
  test.skip(chunk === undefined, 'apps/web-app/dist has no voice chunk (build with prod voice on)');

  test('load + start with a dummy token: storage, cookies and IndexedDB unchanged', async ({ page }) => {
    const outcome = await runVoice(page, chunk ?? '', false);
    // the connection cannot be made (no vendor reachable): the adapter settles as unavailable, never hangs
    expect(outcome).toBe('VendorStepError');
  });

  test('failing control: an injected `loglevel:livekit` (what setLogLevel persists) is caught', async ({
    page,
  }) => {
    test.fail();
    await runVoice(page, chunk ?? '', true);
  });
});
