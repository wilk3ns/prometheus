import { apiPath } from '@prometheus/api-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
