// ADR-S-T8-04: the page's /runtime-config.js, installed before any module under test reads it
import './runtime';
import { apiPath } from '@prometheus/api-client';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { scrubUrl } from '../src/boot/scrub';
import { APP_COPY } from '../src/copy';
import { ageOn } from '../src/age';
import { MOCKUP_DASHBOARD } from '../src/mockup/dashboard-copy';
import { MOCKUP_SIGNIN } from '../src/mockup/signin-copy';
import { createSession } from '../src/session/session';

// T7 M-B1 foundations: the ADR-S-T7-13 address-bar scrub, the ADR-S-T7-07 session (in-memory access token, cookie-only refresh,
// single-flight, cross-tab logout), and the az/ru/en parity of the app's dictionaries (ADR-S-T7-17).

const TOKENS = {
  access_token: 'access-1',
  token_type: 'Bearer',
  expires_in: 900,
  applicant_id: '6f1c1f1e-0d7c-4c5e-9f4b-2f8f1d2a3b4c',
  profile_completed: false,
} as const;

/** The URL a fetch stub was called with. */
const urlOf = (target: RequestInfo | URL | undefined): string =>
  target instanceof URL ? target.href : typeof target === 'string' ? target : (target?.url ?? '');

const json = (status: number, body: unknown): Response =>
  new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': status >= 400 ? 'application/problem+json' : 'application/json' },
  });
const problem = (status: number, code: string) =>
  json(status, { type: 'about:blank', title: code, status, code });

describe('address-bar scrub (ADR-S-T7-13)', () => {
  const magic = 'a'.repeat(43);

  it('captures the magic-link token and the vault token from the fragment and drops the fragment', () => {
    const out = scrubUrl(`https://app.example/auth/magic?lang=az#token=${magic}`);
    expect(out).toEqual({
      cleaned: '/auth/magic?lang=az',
      changed: true,
      captured: { magicToken: magic, vaultToken: null },
    });
    expect(scrubUrl('https://app.example/vault/upload#t=AbCdEfGhIjKlMnOpQr').captured.vaultToken).toBe(
      'AbCdEfGhIjKlMnOpQr',
    );
  });

  it('keeps only lang and intake in the query; every other parameter (code, state, id_token, token) is removed unread', () => {
    const out = scrubUrl(
      'https://app.example/start?lang=ru&intake=chat&code=x&state=y&id_token=z&token=t&t=u',
    );
    expect(out.cleaned).toBe('/start?lang=ru&intake=chat');
    expect(out.changed).toBe(true);
    expect(out.captured).toEqual({ magicToken: null, vaultToken: null });
  });

  it('a malformed capability is never captured; a clean URL is left alone (failing controls)', () => {
    expect(scrubUrl('https://app.example/auth/magic#token=short').captured.magicToken).toBeNull();
    expect(scrubUrl('https://app.example/x#t=../../etc').captured.vaultToken).toBeNull();
    expect(scrubUrl('https://app.example/sign-in?lang=en')).toEqual({
      cleaned: '/sign-in?lang=en',
      changed: false,
      captured: { magicToken: null, vaultToken: null },
    });
  });
});

describe('session (ADR-S-T7-07)', () => {
  // one tab: navigator.locks granted at once (happy-dom has no Web Locks; the cross-tab lock has its own tests below)
  const free = { request: <T>(_name: string, work: () => Promise<T>) => work() };
  beforeAll(() => {
    Object.defineProperty(navigator, 'locks', { value: free, configurable: true });
  });
  afterAll(() => {
    Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true });
  });
  const sessions: { forget(): void }[] = [];
  afterEach(() => {
    for (const s of sessions.splice(0)) s.forget();
  });

  it('refresh: one POST with no body and same-origin credentials, shared by concurrent callers; the token stays in memory', async () => {
    let release: (r: Response) => void = () => undefined;
    const fetch = vi.fn<typeof globalThis.fetch>(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    );
    const s = createSession({ fetch, channel: false });
    sessions.push(s);
    const both = Promise.all([s.refresh(), s.refresh()]);
    release(json(200, TOKENS));
    expect(await both).toEqual(['signed_in', 'signed_in']);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [target, init] = fetch.mock.calls[0] ?? [];
    expect(new URL(urlOf(target)).pathname).toBe('/api/v1/auth/refresh');
    expect(init?.method).toBe('POST');
    expect(init?.body).toBeUndefined();
    expect(init?.credentials).toBe('same-origin');
    // R4a H-1: the rotation outlives a reload of the page, so the browser still stores the rotated cookie
    expect(init?.keepalive).toBe(true);
    expect(s.token.get()).toBe('access-1');
    expect(s.status.value).toBe('signed_in');
    expect(s.account.value).toEqual({ applicantId: TOKENS.applicant_id, profileCompleted: false });
  });

  it('a refused refresh (401 / 403) is a signed-out session; a network failure is "failed", never a fake sign-in', async () => {
    const s = createSession({
      fetch: () => Promise.resolve(problem(401, 'UNAUTHENTICATED')),
      channel: false,
    });
    sessions.push(s);
    expect(await s.refresh()).toBe('signed_out');
    expect(s.status.value).toBe('signed_out');
    expect(s.token.get()).toBeNull();
    const offline = createSession({ fetch: () => Promise.reject(new TypeError('offline')), channel: false });
    sessions.push(offline);
    expect(await offline.refresh()).toBe('failed');
    expect(offline.token.get()).toBeNull();
  });

  it('a 401 on an API call refreshes once and replays with the new bearer', async () => {
    let refreshes = 0;
    const fetch = vi.fn<typeof globalThis.fetch>((target, init) => {
      const path = new URL(urlOf(target)).pathname;
      if (path === '/api/v1/auth/refresh') {
        refreshes += 1;
        return Promise.resolve(json(200, { ...TOKENS, access_token: `access-${String(refreshes + 1)}` }));
      }
      const bearer = new Headers(init?.headers).get('authorization');
      return Promise.resolve(
        bearer === 'Bearer access-2' ? json(200, { ok: true }) : problem(401, 'UNAUTHENTICATED'),
      );
    });
    const s = createSession({ fetch, channel: false });
    sessions.push(s);
    s.signedIn({ ...TOKENS });
    await expect(s.api.get(apiPath`/api/v1/me`)).resolves.toEqual({ ok: true });
    expect(refreshes).toBe(1);
    expect(s.token.get()).toBe('access-2');
  });

  it('logout posts with no body, clears the token and signs the other tabs out', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(() => Promise.resolve(new Response(null, { status: 204 })));
    const tab1 = createSession({ fetch });
    const tab2 = createSession({ fetch });
    sessions.push(tab1, tab2);
    tab1.signedIn({ ...TOKENS });
    tab2.signedIn({ ...TOKENS });
    await tab1.logout();
    const [target, init] = fetch.mock.calls.at(-1) ?? [];
    expect(new URL(urlOf(target)).pathname).toBe('/api/v1/auth/logout');
    expect(init?.body).toBeUndefined();
    expect(tab1.token.get()).toBeNull();
    await vi.waitFor(() => expect(tab2.status.value).toBe('signed_out'));
    expect(tab2.token.get()).toBeNull();
  });
});

describe('M-B5 H-7 sweep: a token rotation that outlives the session', () => {
  const free = { request: <T>(_name: string, work: () => Promise<T>) => work() };
  beforeAll(() => {
    Object.defineProperty(navigator, 'locks', { value: free, configurable: true });
  });
  afterAll(() => {
    Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true });
  });

  it('a refresh answered after sign-out is not adopted (control: without the sign-out it is)', async () => {
    const pending: ((r: Response) => void)[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>((target) =>
      new URL(urlOf(target)).pathname === '/api/v1/auth/refresh'
        ? new Promise<Response>((resolve) => pending.push(resolve))
        : Promise.resolve(new Response(null, { status: 204 })),
    );
    // control
    const kept = createSession({ fetch, channel: false });
    const first = kept.refresh();
    pending.shift()?.(json(200, TOKENS));
    expect(await first).toBe('signed_in');
    expect(kept.token.get()).toBe('access-1');
    kept.forget();
    // A signs out while a rotation is in flight; its late answer must not sign A back in
    const s = createSession({ fetch, channel: false });
    s.signedIn({ ...TOKENS });
    const late = s.refresh();
    await s.logout();
    pending.shift()?.(json(200, { ...TOKENS, access_token: 'access-late' }));
    expect(await late).toBe('signed_out');
    expect(s.status.value).toBe('signed_out');
    expect(s.token.get()).toBeNull();
    // and B signing in meanwhile keeps B (a rotation of A's session cannot replace B's tokens)
    const t = createSession({ fetch, channel: false });
    t.signedIn({ ...TOKENS });
    const stale = t.refresh();
    t.signedIn({ ...TOKENS, access_token: 'access-B', applicant_id: '00000000-0000-4000-8000-00000000000b' });
    pending.shift()?.(json(200, { ...TOKENS, access_token: 'access-A-rotated' }));
    expect(await stale).toBe('signed_in');
    expect(t.token.get()).toBe('access-B');
    t.forget();
  });
});

describe('M-B5 M-41: tokens of another applicant end the previous session first', () => {
  const free = { request: <T>(_name: string, work: () => Promise<T>) => work() };
  beforeAll(() => {
    Object.defineProperty(navigator, 'locks', { value: free, configurable: true });
  });
  afterAll(() => {
    Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true });
  });

  it('a rotation that answers ANOTHER applicant passes through signed_out (the session-end path) before adopting it (control: the same applicant does not)', async () => {
    let next: Record<string, unknown> = { ...TOKENS };
    const fetch = vi.fn<typeof globalThis.fetch>(() => Promise.resolve(json(200, next)));
    const s = createSession({ fetch, channel: false });
    s.signedIn({ ...TOKENS });
    const seen: string[] = [];
    const stop = s.status.subscribe((v) => {
      seen.push(String(v));
    });
    seen.length = 0;
    // control: the same applicant, a plain rotation
    await s.refresh();
    expect(seen).not.toContain('signed_out');
    // another applicant on the shared cookie
    next = { ...TOKENS, access_token: 'access-B', applicant_id: '00000000-0000-4000-8000-00000000000b' };
    await s.refresh();
    expect(seen).toContain('signed_out');
    expect(seen.at(-1)).toBe('signed_in');
    expect(s.account.value?.applicantId).toBe('00000000-0000-4000-8000-00000000000b');
    stop();
    s.forget();
  });
});

describe('dictionaries (ADR-S-T7-17 parity)', () => {
  const shape = (value: unknown): unknown =>
    typeof value === 'object' && value !== null
      ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shape(v)]))
      : typeof value;

  it('az / ru / en have the same keys and kinds, and no empty string', () => {
    for (const dict of [APP_COPY, MOCKUP_DASHBOARD, MOCKUP_SIGNIN]) {
      expect(shape(dict.az)).toEqual(shape(dict.en));
      expect(shape(dict.ru)).toEqual(shape(dict.en));
      for (const locale of ['az', 'ru', 'en'] as const)
        expect(JSON.stringify(dict[locale])).not.toMatch(/:""/);
    }
  });

  it('the studio copy never names WhatsApp (Telegram only, founder decision 2026-12-15)', () => {
    expect(JSON.stringify(APP_COPY)).not.toMatch(/wh?ats\s*-?\s*app|vatsap|в[оа]тс[ао]?п/i);
  });
});

describe('age (the <18 chip only; the server decides every rule)', () => {
  it('counts whole years in UTC, Feb 29 birthdays included', () => {
    const on = new Date('2026-02-28T12:00:00Z');
    expect(ageOn('2008-02-28', on)).toBe(18);
    expect(ageOn('2008-02-29', on)).toBe(17);
    expect(ageOn('2008-03-01', on)).toBe(17);
    expect(ageOn('not-a-date', on)).toBeNull();
  });
});

// R4a H-1: every tab shares the one rotating refresh cookie, and the server revokes the whole family when a replaced cookie comes back.
// A fake server with exactly that rule, one cookie jar for all "tabs", a FIFO lock standing in for navigator.locks, and an in-memory bus.
describe('cross-tab refresh (R4a H-1): no two tabs ever present the same cookie', () => {
  function fakeServer() {
    const state = { valid: 'c0', cookie: 'c0', next: 0, reuse: 0, revoked: false, refreshes: 0 };
    const replaced = new Set<string>();
    const tokensFor = (n: number) => ({ ...TOKENS, access_token: `access-${String(n)}` });
    const fetch: typeof globalThis.fetch = async (target, init) => {
      const path = new URL(urlOf(target)).pathname;
      const sent = state.cookie; // the jar's cookie as the request leaves
      await new Promise((done) => setTimeout(done, 5));
      if (path === '/api/v1/auth/session')
        return json(200, { signed_in: !state.revoked && sent === state.valid });
      if (path === '/api/v1/auth/refresh' && init?.method === 'POST') {
        state.refreshes += 1;
        if (state.revoked) return problem(401, 'UNAUTHENTICATED');
        if (replaced.has(sent)) {
          state.reuse += 1;
          state.revoked = true; // REUSE_DETECTED: the whole family goes
          return problem(401, 'UNAUTHENTICATED');
        }
        if (sent !== state.valid) return problem(401, 'UNAUTHENTICATED');
        replaced.add(sent);
        state.next += 1;
        state.valid = `c${String(state.next)}`;
        state.cookie = state.valid; // Set-Cookie lands before the response resolves
        return json(200, tokensFor(state.next));
      }
      return problem(404, 'NOT_FOUND');
    };
    return { state, fetch };
  }

  /** navigator.locks semantics for one name: FIFO, the next holder starts only after the previous callback settled. */
  function fifoLock() {
    let tail: Promise<unknown> = Promise.resolve();
    return {
      request<T>(_name: string, work: () => Promise<T>): Promise<T> {
        const run = tail.then(work, work);
        tail = run.catch(() => undefined);
        return run;
      },
    };
  }

  function hub() {
    const members: ((event: MessageEvent) => void)[][] = [];
    return () => {
      const mine: ((event: MessageEvent) => void)[] = [];
      members.push(mine);
      return {
        postMessage(message: unknown) {
          for (const other of members)
            if (other !== mine)
              for (const listener of other)
                queueMicrotask(() => listener(new MessageEvent('message', { data: message })));
        },
        addEventListener(_type: 'message', listener: (event: MessageEvent) => void) {
          mine.push(listener);
        },
      };
    };
  }

  it('three tabs booting at once under the shared lock: all signed in, zero reuse, the family intact', async () => {
    const server = fakeServer();
    const lock = fifoLock();
    const join = hub();
    const tabs = [1, 2, 3].map(() => createSession({ fetch: server.fetch, channel: join(), locks: lock }));
    expect(await Promise.all(tabs.map((tab) => tab.boot()))).toEqual(['signed_in', 'signed_in', 'signed_in']);
    expect(server.state.reuse).toBe(0);
    expect(server.state.revoked).toBe(false);
    expect(server.state.refreshes).toBe(3);
  });

  it('failing control: the same boot WITHOUT a shared lock trips reuse detection and revokes everyone', async () => {
    const server = fakeServer();
    const join = hub();
    const tabs = [1, 2, 3].map(() =>
      createSession({ fetch: server.fetch, channel: join(), locks: { request: (_n, work) => work() } }),
    );
    await Promise.all(tabs.map((tab) => tab.boot()));
    expect(server.state.reuse).toBeGreaterThan(0);
    expect(server.state.revoked).toBe(true);
  });

  it('a sign-in in one tab: the others re-probe, then refresh one at a time; nobody is signed out', async () => {
    const server = fakeServer();
    const lock = fifoLock();
    const join = hub();
    const [a, b, c] = [1, 2, 3].map(() =>
      createSession({ fetch: server.fetch, channel: join(), locks: lock }),
    ) as [
      ReturnType<typeof createSession>,
      ReturnType<typeof createSession>,
      ReturnType<typeof createSession>,
    ];
    // tabs B and C are signed out; tab A completes a sign-in (the server set a fresh cookie for the new family)
    for (const tab of [b, c]) expect(await tab.boot()).toBe('signed_in');
    b.forget();
    await vi.waitFor(() => expect(c.status.value).toBe('signed_out'));
    server.state.valid = 'fresh';
    server.state.cookie = 'fresh';
    a.signedIn(TOKENS);
    await vi.waitFor(() => {
      expect(b.status.value).toBe('signed_in');
      expect(c.status.value).toBe('signed_in');
    });
    expect(server.state.reuse).toBe(0);
    expect(a.status.value).toBe('signed_in');
  });

  it('no Web Locks: each tab waits its own jitter and re-probes before rotating; zero reuse', async () => {
    const server = fakeServer();
    const join = hub();
    const waits = [0, 60, 120];
    const tabs = waits.map((ms) =>
      createSession({ fetch: server.fetch, channel: join(), locks: null, jitterMs: () => ms }),
    );
    expect(await Promise.all(tabs.map((tab) => tab.boot()))).toEqual(['signed_in', 'signed_in', 'signed_in']);
    expect(server.state.reuse).toBe(0);
  });

  it('a boot that cannot reach the server is "unreachable" (a retry state), never signed out (R4a N-C)', async () => {
    const offline = createSession({
      fetch: () => Promise.reject(new TypeError('offline')),
      channel: false,
      locks: fifoLock(),
    });
    expect(await offline.boot()).toBe('failed');
    expect(offline.status.value).toBe('unreachable');
  });
});
