// Client-state evidence for the ADR-S-T7-16 auto-guard (ENG-T7 1.1 items 2 and 4, G2/G5: zero client storage before consent on
// pay./apex, none at all on app./ops.). Two independent layers, so neither a write the page makes while it unloads nor a cookie script
// cannot see slips through:
//   1. an init-script trap that records every storage-writing API call the page makes, from the first byte of every document;
//   2. a real unload (navigate away, so `pagehide`/`visibilitychange` handlers run), then a fresh read of the same origin in the same tab
//      (sessionStorage is per tab), plus every cookie in the browser context, HttpOnly included, through `context.cookies()`.
import type { Page } from '@playwright/test';
import type { GuardCookie } from './vendor-profile.ts';

/** Served by support/static-server.ts on every probe origin: an empty same-origin document that runs no script of the app. */
export const STORAGE_PROBE_PATH = '/__guard/storage-probe';
/** Served by support/static-server.ts: answers with a `Set-Cookie: ...; HttpOnly` (the failing control of the cookie check). */
export const HTTPONLY_COOKIE_CONTROL_PATH = '/__guard-control/httponly-cookie';

export interface ClientState {
  /**
   * Storage-writing API calls the trap saw, in order, each tagged with the writing frame's origin and, where the API names one, the key
   * (R3a MED: `localStorage.setItem "k" @ http://...`, `indexedDB.open "db" @ ...`, `document.cookie= "name" @ ...`,
   * `navigator.storage.getDirectory @ ...`; never a value; support/vendor-profile.ts `splitWrite`).
   */
  readonly writes: readonly string[];
  readonly localStorage: number;
  readonly sessionStorage: number;
  readonly indexedDB: number;
  readonly caches: number;
  readonly opfsEntries: number;
  readonly serviceWorkers: number;
  /** Every cookie in the context, HttpOnly and third-party included (judged by support/vendor-profile.ts `judgeCookies`). */
  readonly cookies: readonly GuardCookie[];
}

export const NO_CLIENT_STATE: ClientState = {
  writes: [],
  localStorage: 0,
  sessionStorage: 0,
  indexedDB: 0,
  caches: 0,
  opfsEntries: 0,
  serviceWorkers: 0,
  cookies: [],
};

declare global {
  interface Window {
    __storageWrites?: string[];
    __guardStorageWrite?: (what: string) => void;
  }
}

/** Installs the write trap on every document the page loads (call before the first `goto`). */
export async function installStorageTrap(page: Page): Promise<string[]> {
  const reported: string[] = [];
  // best effort: the binding carries a write out of a running page, but not out of one that is unloading (measured in Chromium); a
  // write in an unload handler is caught by the post-unload read instead
  await page.exposeBinding('__guardStorageWrite', (_source, what: string) => {
    reported.push(what);
  });
  await page.addInitScript(() => {
    const writes: string[] = (window.__storageWrites = []);
    // tagged with the writing frame's origin (ADR-S-T7-21 (b)): a vendor iframe's write is told apart from one on a Prometheus origin
    const report = (api: string, key?: string): void => {
      // the key NAME only (never the value), JSON-quoted so any character survives, capped so a hostile name cannot flood the report
      const named = key === undefined ? api : `${api} ${JSON.stringify(key.slice(0, 120))}`;
      const what = `${named} @ ${self.origin}`;
      writes.push(what);
      try {
        window.__guardStorageWrite?.(what);
      } catch {
        // the binding is best effort during unload; the in-page list and the post-unload read still hold the evidence
      }
    };
    /** The name the first argument gives (`setItem(key)`, `open(name)`, `cookieStore.set(name | { name })`); none for keyless APIs. */
    const keyOf = (first: unknown): string | undefined => {
      if (typeof first === 'string') return first;
      if (typeof first === 'object' && first !== null) {
        const name: unknown = Reflect.get(first, 'name');
        if (typeof name === 'string') return name;
      }
      return undefined;
    };
    const wrap = (
      target: object | undefined,
      key: string,
      label: string | ((self: unknown) => string),
      keyed = false,
    ): void => {
      if (target === undefined) return;
      const original: unknown = Reflect.get(target, key);
      if (typeof original !== 'function') return;
      Reflect.set(target, key, function (this: unknown, ...args: unknown[]): unknown {
        report(typeof label === 'string' ? label : label(this), keyed ? (keyOf(args[0]) ?? '') : undefined);
        const result: unknown = Reflect.apply(original, this, args);
        return result;
      });
    };
    /** Which Web Storage area a `setItem` writes to (reading the globals can throw in a sandboxed frame: then the area is unknown). */
    const area = (self: unknown): string => {
      try {
        if (self === window.localStorage) return 'localStorage.setItem';
        if (self === window.sessionStorage) return 'sessionStorage.setItem';
      } catch {
        // fall through
      }
      return 'Storage.setItem';
    };
    const proto = (name: string): object | undefined => {
      const ctor: unknown = Reflect.get(globalThis, name);
      return typeof ctor === 'function' ? (ctor.prototype as object) : undefined;
    };
    wrap(proto('Storage'), 'setItem', area, true);
    wrap(proto('IDBFactory'), 'open', 'indexedDB.open', true);
    wrap(proto('CacheStorage'), 'open', 'caches.open', true);
    wrap(proto('StorageManager'), 'getDirectory', 'navigator.storage.getDirectory');
    wrap(proto('StorageManager'), 'persist', 'navigator.storage.persist');
    wrap(proto('ServiceWorkerContainer'), 'register', 'serviceWorker.register');
    wrap(proto('CookieStore'), 'set', 'cookieStore.set', true);
    const cookie = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
    if (cookie?.get !== undefined && cookie.set !== undefined) {
      // the native accessors, as plain function properties (called with the document as `this` below)
      const native = cookie as {
        readonly get: (this: Document) => string;
        readonly set: (this: Document, value: string) => void;
      };
      Object.defineProperty(Document.prototype, 'cookie', {
        configurable: true,
        enumerable: cookie.enumerable ?? true,
        get(this: Document) {
          return native.get.call(this);
        },
        set(this: Document, value: string) {
          report('document.cookie=', value.split(';')[0]?.split('=')[0]?.trim() ?? '');
          native.set.call(this, value);
        },
      });
    }
  });
  return reported;
}

interface DirectoryKeys {
  keys(): AsyncIterable<string>;
}

/**
 * Reads what the current document recorded, then forces a real unload and re-reads each origin from a fresh document in the same tab
 * (`origins` defaults to the current page's; NIT-A: the guard passes every origin the test visited, so a property-assignment write to an
 * earlier origin, which bypasses the `setItem` trap, is still read back). Counts are summed over the origins. Leaves the page on the
 * storage probe document of the last origin read.
 */
export async function unloadAndReadClientState(
  page: Page,
  reported: readonly string[],
  origins: readonly string[] = [],
): Promise<ClientState> {
  const current = new URL(page.url()).origin;
  const live = await page.evaluate(() => window.__storageWrites ?? []);
  await page.goto('about:blank'); // pagehide, visibilitychange and unload handlers run here
  // snapshot now: the probe document's own reads below go through the same trap
  const unloadReported = [...reported];
  const total = {
    localStorage: 0,
    sessionStorage: 0,
    indexedDB: 0,
    caches: 0,
    opfsEntries: 0,
    serviceWorkers: 0,
  };
  for (const origin of [...new Set([...origins, current])]) {
    await page.goto(`${origin}${STORAGE_PROBE_PATH}`);
    const stored = await page.evaluate(async () => {
      const directory = (await navigator.storage.getDirectory()) as unknown as DirectoryKeys;
      let opfsEntries = 0;
      for await (const name of directory.keys()) if (name !== '') opfsEntries += 1;
      return {
        localStorage: window.localStorage.length,
        sessionStorage: window.sessionStorage.length,
        indexedDB: (await window.indexedDB.databases()).length,
        caches: (await window.caches.keys()).length,
        opfsEntries,
        serviceWorkers: (await navigator.serviceWorker.getRegistrations()).length,
      };
    });
    for (const key of Object.keys(total) as (keyof typeof total)[]) total[key] += stored[key];
  }
  const cookies = (await page.context().cookies()).map((c) => ({
    name: c.name,
    domain: c.domain,
    expires: c.expires,
    path: c.path,
    httpOnly: c.httpOnly,
    secure: c.secure,
    sameSite: c.sameSite,
  }));
  return { writes: [...new Set([...live, ...unloadReported])], ...total, cookies };
}
