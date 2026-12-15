// ADR-S-T7-24 runtime storage guard (T7 M-B2): the PRODUCTION voice adapter (apps/web-app/dist, `@elevenlabs/client` + its inlined
// livekit-client `loglevel`) is loaded and started with a dummy conversation token on the app. origin, under the strict app CSP, and the
// origin's client state must stay exactly as it was: localStorage, sessionStorage, document.cookie and the browser context's cookies,
// IndexedDB. The auto-guard (support/guard.ts) traps every write from the first byte and re-reads the origin after a real unload; the
// spec also snapshots before and after itself. Failing control: the same flow with `loglevel:livekit` injected (what a `setLogLevel`
// call would persist) must fail.
// R4b M-13: (a) the guard is only meaningful if the probe really runs the vendor code that consults storage. The evidence test (plain
// Playwright, no guard: it writes the key on purpose) shows the chunk's OWN inlined loglevel read path picks up an injected
// `loglevel:livekit=TRACE`: LiveKit's debug/trace console output appears only when the key is set AND the chunk runs; the same key without
// the chunk, and the chunk without the key, produce none. (b) Reach: module evaluation, Room construction, the connect attempt to the
// region's fixed host (Chromium's fake microphone, refused WebSocket), LiveKit's disconnect path and the adapter's failure path run; a real Room connect, track publish and a remote hang-up need a live
// agent and stay a T8 RELEASE_AUDIT item (live call on a real origin, before/after snapshot). (c) In CI a missing voice chunk FAILS.
//
// No vendor is reached: the page's off-origin WebSocket / fetch / RTCPeerConnection are refused in the page before any request exists
// (the SDK's connection attempt fails at once and the adapter settles `unavailable`), so the guard's off-origin rule stays strict.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { test as plain } from '@playwright/test';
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

/** Refuses every off-origin WebSocket / fetch / RTCPeerConnection in the page before any request exists (no vendor is ever reached). */
async function refuseVendorNetwork(page: Page): Promise<void> {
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
}

/** Imports the chunk and runs `prodVoice.start` with a dummy token on the GLOBAL hosts; resolves with its outcome. */
function startChunk(page: Page, chunk: string): Promise<string> {
  return page.evaluate(
    async ({ path }) => {
      const mod = (await import(path)) as Record<string, unknown>;
      const port = Object.values(mod).find(
        (v): v is { start: (...args: unknown[]) => Promise<unknown> } =>
          typeof v === 'object' && v !== null && typeof (v as { start?: unknown }).start === 'function',
      );
      if (port === undefined) return 'no VoiceClientPort export';
      try {
        await port.start(`dummy.${'0'.repeat(40)}`, () => undefined, {
          locale: 'en',
          greeting: '',
          region: 'GLOBAL',
        });
        return 'started';
      } catch (error) {
        return error instanceof Error ? error.name : 'rejected';
      }
    },
    { path: `/assets/${chunk}` },
  );
}

/** Loads the voice chunk the production build emitted and runs `prodVoice.start` with a dummy token; resolves with its outcome. */
async function runVoice(page: Page, chunk: string, inject: boolean): Promise<string> {
  await refuseVendorNetwork(page);
  await page.goto(url(PORT.app, '/sign-in'));
  await expect(page.locator('#signInTitle')).toBeVisible();
  const before = await snapshot(page);
  expect(before).toEqual({ local: [], session: [], cookie: '', idb: [] });
  if (inject) await page.evaluate(() => localStorage.setItem('loglevel:livekit', 'DEBUG'));
  const outcome = await startChunk(page, chunk);
  expect(await snapshot(page)).toEqual(before);
  return outcome;
}

const CHUNK = voiceChunk();
/**
 * Chromium's fake microphone (never a real device): without it the SDK stops at the microphone request, before LiveKit's Room exists, and
 * the probe would cover module evaluation only. With it the Room is built and its connect attempt to the region's host is made (refused
 * in the page).
 */
const FAKE_MEDIA = {
  launchOptions: { args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] },
  permissions: ['microphone'],
};
plain.use(FAKE_MEDIA);
test.use(FAKE_MEDIA);
/** R4b M-13 (c): locally a missing chunk skips (no prod build yet); in CI it fails, so a renamed chunk can never switch the guard off. */
const requireChunk = (): string => {
  if (CHUNK === undefined && process.env['CI'] !== undefined)
    throw new Error('apps/web-app/dist has no voice-*.js chunk: the ADR-S-T7-24 storage guard cannot run');
  return CHUNK ?? '';
};

/**
 * LiveKit's below-info console lines: the inlined loglevel prints `debug` through console.log and `trace` through console.trace (observed:
 * "room event connectionStateChanged", "error trying to establish signal connection", "already disconnected" appear only at TRACE).
 */
async function vendorVerboseLines(page: Page, chunk: string | null, key: boolean): Promise<number> {
  let lines = 0;
  page.on('console', (message) => {
    if (['log', 'debug', 'trace'].includes(message.type())) lines += 1;
  });
  await refuseVendorNetwork(page);
  await page.goto(url(PORT.app, '/sign-in'));
  if (key) await page.evaluate(() => localStorage.setItem('loglevel:livekit', 'TRACE'));
  if (chunk !== null) expect(await startChunk(page, chunk)).toBe('VendorStepError');
  await page.waitForTimeout(250);
  return lines;
}

plain.describe('ADR-S-T7-24 evidence (R4b M-13 a): the probe runs the vendor code that reads storage', () => {
  plain.skip(CHUNK === undefined && process.env['CI'] === undefined, 'no prod build with the voice chunk');

  plain(
    "an injected loglevel key changes the chunk's own logging; neither the key alone nor the chunk alone does",
    async ({ browser }) => {
      const chunk = requireChunk();
      const run = async (withChunk: boolean, key: boolean): Promise<number> => {
        const context = await browser.newContext({ permissions: ['microphone'] });
        try {
          return await vendorVerboseLines(await context.newPage(), withChunk ? chunk : null, key);
        } finally {
          await context.close();
        }
      };
      const both = await run(true, true);
      expect(both, 'LiveKit read the injected level from storage and logged verbosely').toBeGreaterThan(0);
      expect(await run(false, true), 'the key alone logs nothing (the lines come from the chunk)').toBe(0);
      expect(await run(true, false), 'the chunk alone stays at its default level').toBe(0);
    },
  );
});

test.describe('ADR-S-T7-24: the production voice adapter leaves no client state', () => {
  test.skip(
    CHUNK === undefined && process.env['CI'] === undefined,
    'apps/web-app/dist has no voice chunk (build with prod voice on)',
  );

  test('load + start with a dummy token: storage, cookies and IndexedDB unchanged', async ({ page }) => {
    const outcome = await runVoice(page, requireChunk(), false);
    // the connection cannot be made (no vendor reachable): the adapter settles as unavailable, never hangs
    expect(outcome).toBe('VendorStepError');
  });

  test('failing control: an injected `loglevel:livekit` (what setLogLevel persists) is caught', async ({
    page,
  }) => {
    test.fail();
    await runVoice(page, requireChunk(), true);
  });
});
