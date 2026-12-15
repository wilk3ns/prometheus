import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SERVER_EVENT_NAMES, createTelemetry, scrubPath, type Telemetry } from '../src/index.js';

interface SentBatch {
  readonly via: 'fetch' | 'beacon';
  readonly body: Record<string, unknown> & { events: Record<string, unknown>[] };
  readonly headers?: Record<string, string>;
  readonly keepalive?: boolean;
  readonly referrerPolicy?: ReferrerPolicy;
}

let sent: SentBatch[] = [];
let instances: Telemetry[] = [];
const nav = navigator as Navigator & { globalPrivacyControl?: boolean };

function telemetry(options: Parameters<typeof createTelemetry>[0] = {}): Telemetry {
  const t = createTelemetry(options);
  instances.push(t);
  return t;
}

beforeEach(() => {
  sent = [];
  history.replaceState(null, '', '/en/');
  vi.stubGlobal(
    'fetch',
    vi.fn((_url: string, init: RequestInit) => {
      sent.push({
        via: 'fetch',
        body: JSON.parse(init.body as string) as SentBatch['body'],
        headers: init.headers as Record<string, string>,
        ...(init.keepalive === undefined ? {} : { keepalive: init.keepalive }),
        ...(init.referrerPolicy === undefined ? {} : { referrerPolicy: init.referrerPolicy }),
      });
      return Promise.resolve(new Response(null, { status: 204 }));
    }),
  );
  Object.defineProperty(nav, 'sendBeacon', {
    configurable: true,
    value: vi.fn((_url: string, data: Blob) => {
      void data
        .text()
        .then((text) => sent.push({ via: 'beacon', body: JSON.parse(text) as SentBatch['body'] }));
      return true;
    }),
  });
});

afterEach(() => {
  for (const t of instances) t.dispose();
  instances = [];
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(nav, 'globalPrivacyControl');
});

describe('route scrub (client half of the dual-layer normaliser)', () => {
  it.each([
    ['/p/9f8e7d6c5b4a39281706f5e4d3c2b1a0?x=1#y', '/p/[REDACTED]'],
    ['/p/abc/def', '/p/[REDACTED]'],
    ['/en/app/vault#t=upload-capability-token', '/en/app/vault'],
    ['/auth/callback?code=secret&state=s', '/auth/callback'],
    ['/en/applications/7d0c4f0e-2b6a-4c1e-9a43-1f8f3c2b9d10/docs', '/en/applications/:id/docs'],
    ['/orders/123456', '/orders/:n'],
    ['/magic/eyJhbGciOiJIUzI1NiJ9', '/magic/:token'],
    ['/x/AbCdEfGhIjKlMnOpQrStUvWx', '/x/:token'],
    ['/az/', '/az/'],
  ])('%s -> %s', (raw, expected) => {
    expect(scrubPath(raw)).toBe(expected);
  });

  it('never sends a pay-link token, query or fragment in a path or the landing path', () => {
    history.replaceState(null, '', '/p/9f8e7d6c5b4a39281706f5e4d3c2b1a0?utm_source=whatsapp#t=x');
    const t = telemetry();
    expect(t.track('pay_page_viewed')).toBe(true);
    t.flush();
    const raw = JSON.stringify(sent);
    expect(raw).not.toContain('9f8e7d6c');
    expect(raw).not.toContain('#t=');
    expect(sent[0]?.body).toMatchObject({ landing_path: '/p/[REDACTED]', utm_source: 'whatsapp' });
    expect(sent[0]?.body.events[0]).toMatchObject({ name: 'pay_page_viewed', path: '/p/[REDACTED]' });
  });
});

describe('consent: Global Privacy Control and analytics_opt_out (U-1)', () => {
  it('collects and sends nothing when navigator.globalPrivacyControl is on', () => {
    Object.defineProperty(nav, 'globalPrivacyControl', { configurable: true, value: true });
    const t = telemetry();
    expect(t.track('landing_engaged_10s')).toBe(false);
    t.flush();
    expect(sent).toEqual([]);
  });

  it('failing control: the same call is collected and sent without GPC', () => {
    const t = telemetry();
    expect(t.track('landing_engaged_10s')).toBe(true);
    t.flush();
    expect(sent).toHaveLength(1);
  });

  it('starts opted out on request, and setOptOut(true) drops what is queued', () => {
    const t = telemetry({ optedOut: true });
    expect(t.track('intake_started')).toBe(false);
    t.setOptOut(false);
    expect(t.track('intake_started')).toBe(true);
    t.setOptOut(true);
    t.flush();
    expect(sent).toEqual([]);
    expect(t.track('intake_started')).toBe(false);
  });
});

describe('client events only (server authority, docs/12 ADR-12.5)', () => {
  it.each(SERVER_EVENT_NAMES)('refuses the server-authoritative name %s at run time', (name) => {
    const t = telemetry();
    // a dynamic name escapes the compile-time ban; the run-time ban still holds
    expect(t.track(name as string)).toBe(false);
    t.flush();
    expect(sent).toEqual([]);
  });

  it('bans the server names at compile time', () => {
    const t = telemetry();
    // @ts-expect-error -- order_paid is server-authoritative (comm 2026-12-13 waterfall row)
    expect(t.track('order_paid')).toBe(false);
    // @ts-expect-error -- account_registered is server-authoritative
    expect(t.track('account_registered')).toBe(false);
    expect(t.track('checkout_started')).toBe(true);
  });

  it('covers the six waterfall server names and the three counselor names', () => {
    expect([...SERVER_EVENT_NAMES].sort()).toEqual(
      [
        'account_registered',
        'intake_completed',
        'match_shortlisted',
        'order_paid',
        'stage6_pack_ready',
        'portal_submitted',
        'counselor_turn',
        'counselor_short_circuit',
        'counselor_throttled',
      ].sort(),
    );
  });

  it.each([
    ['a malformed name', 'Landing-Engaged', undefined],
    ['free text in a prop', 'cta_clicked', { label: 'Start now, please' }],
    ['an uppercase key', 'cta_clicked', { Label: 'start' }],
    ['a fractional number', 'cta_clicked', { n: 1.5 }],
    ['a nested object', 'cta_clicked', { a: { b: 1 } } as unknown as Record<string, string>],
    [
      'seventeen props',
      'cta_clicked',
      Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${String(i)}`, i])),
    ],
  ])('drops %s instead of poisoning the batch (the server would 400 the whole batch)', (_, name, props) => {
    const t = telemetry();
    expect(t.track(name, props)).toBe(false);
  });
});

describe('batching and transport', () => {
  it('flushes after 5 s with fetch keepalive, same-origin, one in-memory session id', () => {
    vi.useFakeTimers();
    const t = telemetry({ locale: () => 'az' });
    t.track('cta_clicked', { slot: 'hero', n: 2, ok: true });
    t.track('scroll_milestone', { pct: 50 });
    expect(sent).toHaveLength(0);
    vi.advanceTimersByTime(5_000);
    expect(sent).toHaveLength(1);
    const batch = sent[0];
    expect(batch?.via).toBe('fetch');
    expect(batch?.keepalive).toBe(true);
    expect(batch?.body).toMatchObject({
      session_id: t.sessionId,
      locale: 'az',
      device_class: expect.any(String),
    });
    expect(batch?.body.events).toHaveLength(2);
    expect(batch?.body.events[0]).toMatchObject({
      name: 'cta_clicked',
      props: { slot: 'hero', n: 2, ok: true },
    });
    expect(batch?.body.events[0]?.['event_id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('flushes at 20 events and never sends more than 20 in a batch', () => {
    const t = telemetry();
    for (let i = 0; i < 45; i += 1) t.track('cta_clicked', { n: i });
    t.flush();
    expect(sent.map((b) => b.body.events.length)).toEqual([20, 20, 5]);
  });

  it('splits batches to stay under the 16 KB ingest limit', () => {
    const t = telemetry();
    const big = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`k${String(i)}`, 'v'.repeat(48)]));
    for (let i = 0; i < 19; i += 1) expect(t.track('cta_clicked', big)).toBe(true);
    t.flush();
    expect(sent.length).toBeGreaterThan(1);
    for (const batch of sent) expect(JSON.stringify(batch.body).length).toBeLessThanOrEqual(16 * 1024);
  });

  it('never uses a beacon: on pagehide it sends by keepalive fetch with no Referer (MED-1)', async () => {
    const t = telemetry();
    t.track('landing_engaged_10s');
    dispatchEvent(new Event('pagehide'));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    // a beacon carries the page URL (on pay. the /p/<token> capability) as Referer and cannot opt out
    expect(sent[0]).toMatchObject({ via: 'fetch', keepalive: true, referrerPolicy: 'no-referrer' });
    await new Promise((resolve) => setTimeout(resolve, 0)); // a beacon's body would land here (Blob.text is async)
    expect(sent.map((batch) => batch.via)).toEqual(['fetch']);
    expect(t.sessionId).toBe(sent[0]?.body['session_id']);
  });

  it('keeps headers (bearer, X-PTN) on unload by using fetch keepalive', () => {
    const t = telemetry({ headers: () => ({ 'x-ptn': 'nonce-1' }) });
    t.track('pay_page_viewed');
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    Reflect.deleteProperty(document, 'visibilityState');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      via: 'fetch',
      keepalive: true,
      referrerPolicy: 'no-referrer',
      headers: { 'x-ptn': 'nonce-1' },
    });
  });

  it('keeps only well-formed UTM values (first touch, RAM only)', () => {
    history.replaceState(null, '', '/en/?utm_source=IG&utm_medium=a%20b&utm_campaign=x@y.com');
    const t = telemetry();
    t.track('cta_clicked');
    t.flush();
    expect(sent[0]?.body['utm_source']).toBe('ig');
    expect(sent[0]?.body).not.toHaveProperty('utm_medium');
    expect(sent[0]?.body).not.toHaveProperty('utm_campaign');
  });
});

describe('zero client storage at run time (ADR-12.1)', () => {
  const STORAGE_GLOBALS = [
    'localStorage',
    'sessionStorage',
    'indexedDB',
    'caches',
    'cookieStore',
    'openDatabase',
  ];
  let touched: string[] = [];
  const restore: (() => void)[] = [];

  function trap(target: object, name: string): void {
    const own = Object.getOwnPropertyDescriptor(target, name);
    let proto: object | null = Object.getPrototypeOf(target) as object | null;
    let inherited: PropertyDescriptor | undefined;
    while (own === undefined && proto !== null && inherited === undefined) {
      inherited = Object.getOwnPropertyDescriptor(proto, name);
      proto = Object.getPrototypeOf(proto) as object | null;
    }
    Object.defineProperty(target, name, {
      configurable: true,
      get() {
        touched.push(name);
        return undefined;
      },
      set() {
        touched.push(name);
      },
    });
    restore.push(() => {
      if (own === undefined) Reflect.deleteProperty(target, name);
      else Object.defineProperty(target, name, own);
    });
  }

  beforeEach(() => {
    touched = [];
    for (const name of STORAGE_GLOBALS) trap(globalThis, name);
    trap(document, 'cookie');
  });

  afterEach(() => {
    for (const undo of restore.splice(0)) undo();
  });

  it('reads and writes no cookie, Web Storage, IndexedDB, Cache API or CookieStore across a full lifecycle', async () => {
    history.replaceState(null, '', '/p/9f8e7d6c5b4a39281706f5e4d3c2b1a0?utm_source=ig');
    const t = telemetry({ locale: () => 'ru', headers: () => undefined });
    for (let i = 0; i < 25; i += 1) t.track('cta_clicked', { n: i });
    t.setOptOut(true);
    t.setOptOut(false);
    t.track('landing_engaged_10s');
    dispatchEvent(new Event('pagehide'));
    t.dispose();
    await vi.waitFor(() => expect(sent.length).toBeGreaterThan(0));
    expect(touched).toEqual([]);
  });

  it('failing control: the traps do see a storage access', () => {
    const name = 'localStorage';
    Reflect.get(globalThis, name);
    void Reflect.get(document, 'cookie');
    expect(touched).toEqual(['localStorage', 'cookie']);
  });
});
