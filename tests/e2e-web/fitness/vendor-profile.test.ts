// Failing controls of the guard's vendor profiles (support/vendor-profile.ts, ADR-S-T7-21 (b)): the Stripe exemption is one exact cookie
// tuple with a bounded lifetime, the request rules come from the pay. prod CSP, and a Prometheus-origin write always fails.
import { describe, expect, it } from 'vitest';
import {
  APP_SESSION_COOKIE,
  judgeAppSessionCookies,
  STRIPE_EXEMPT_COOKIE,
  STRIPE_FRAME_ORIGINS,
  STRIPE_ALLOWED_VENDOR_WRITES,
  STRIPE_PAGE_ORIGINS,
  judgeCookies,
  judgeWrites,
  offOriginAllowed,
  splitWrite,
  type GuardCookie,
} from '../support/vendor-profile.ts';

const NOW = 1_800_000_000;
const PAY_HOST = 'pay.prometheusedu.localhost';
const opts = { prometheusHosts: [PAY_HOST, 'prometheusedu.localhost'], nowSeconds: NOW };
const cfBm = (over: Partial<GuardCookie> = {}): GuardCookie => ({
  name: '__cf_bm',
  domain: '.hcaptcha.com',
  expires: NOW + 1800,
  ...over,
});

describe('judgeCookies', () => {
  it('tolerates exactly one __cf_bm on .hcaptcha.com, living at most 3600 s, under the stripe profile', () => {
    expect(judgeCookies('stripe', [cfBm()], opts)).toEqual([]);
    expect(
      judgeCookies('stripe', [cfBm({ expires: NOW + STRIPE_EXEMPT_COOKIE.maxLifetimeSeconds })], opts),
    ).toEqual([]);
    expect(judgeCookies('stripe', [cfBm({ expires: -1 })], opts)).toEqual([]);
  });

  it.each<[string, GuardCookie[], 'none' | 'stripe']>([
    ['__cf_bm on the pay. host', [cfBm({ domain: PAY_HOST })], 'stripe'],
    ['__cf_bm on the apex (covers pay.)', [cfBm({ domain: '.prometheusedu.localhost' })], 'stripe'],
    ['a look-alike name __cf_bm2', [cfBm({ name: '__cf_bm2' })], 'stripe'],
    ['a look-alike domain .hcaptcha.com.evil.test', [cfBm({ domain: '.hcaptcha.com.evil.test' })], 'stripe'],
    ['the exempt tuple under profile none', [cfBm()], 'none'],
    [
      '__stripe_mid on a vendor domain',
      [{ name: '__stripe_mid', domain: '.stripe.com', expires: NOW + 60 }],
      'stripe',
    ],
    [
      '__stripe_sid on the pay. host',
      [{ name: '__stripe_sid', domain: PAY_HOST, expires: NOW + 60 }],
      'stripe',
    ],
    ['a __cf_bm living longer than 3600 s', [cfBm({ expires: NOW + 3601 })], 'stripe'],
    ['the exempt cookie twice', [cfBm(), cfBm()], 'stripe'],
    ['any other vendor cookie', [{ name: 'm', domain: '.stripe.com', expires: NOW + 60 }], 'stripe'],
  ])('fails: %s', (_name, cookies, profile) => {
    expect(judgeCookies(profile, cookies, opts)).toHaveLength(1);
  });
});

describe('offOriginAllowed', () => {
  it('reads the Stripe origins from the pay. production CSP', () => {
    expect(STRIPE_PAGE_ORIGINS).toEqual(
      expect.arrayContaining(['https://js.stripe.com', 'https://api.stripe.com', 'https://hooks.stripe.com']),
    );
    expect(STRIPE_FRAME_ORIGINS).toEqual(['https://js.stripe.com', 'https://hooks.stripe.com']);
  });

  it('lets the page reach only the CSP origins, and a Stripe frame subtree what Stripe embeds', () => {
    expect(offOriginAllowed('stripe', 'https://js.stripe.com/v3/', [])).toBe(true);
    expect(offOriginAllowed('stripe', 'https://newassets.hcaptcha.com/x.js', [])).toBe(false);
    expect(
      offOriginAllowed('stripe', 'https://newassets.hcaptcha.com/x.js', [
        'https://newassets.hcaptcha.com/captcha/v1/frame',
        'https://js.stripe.com/v3/elements-inner-card.html',
      ]),
    ).toBe(true);
    expect(offOriginAllowed('stripe', 'https://evil.test/x', ['https://evil.test/frame'])).toBe(false);
  });

  it('fails the fraud-signals hosts everywhere and allows nothing under profile none', () => {
    for (const host of ['m.stripe.network', 'm.stripe.com'])
      expect(
        offOriginAllowed('stripe', `https://${host}/inner.html`, ['https://js.stripe.com/v3/x.html']),
      ).toBe(false);
    expect(offOriginAllowed('none', 'https://js.stripe.com/v3/', [])).toBe(false);
  });
});

describe('judgeWrites', () => {
  const pay = 'http://pay.prometheusedu.localhost:7080';
  const listed = (api: string, key: string | null, origin: string): boolean =>
    origin === 'https://js.stripe.com' && api === 'localStorage.setItem' && key === 'allowed-key';

  it('reads the API, the key name and the origin back from the trap format', () => {
    expect(splitWrite('localStorage.setItem "a @ b" @ https://js.stripe.com')).toEqual({
      api: 'localStorage.setItem',
      key: 'a @ b',
      origin: 'https://js.stripe.com',
    });
    expect(splitWrite(`navigator.storage.getDirectory @ ${pay}`)).toEqual({
      api: 'navigator.storage.getDirectory',
      key: null,
      origin: pay,
    });
  });

  it('a Prometheus-origin write always fails; a vendor-frame write passes only when exactly allow-listed', () => {
    const writes = [
      `localStorage.setItem "allowed-key" @ ${pay}`,
      'localStorage.setItem "allowed-key" @ https://js.stripe.com',
      'indexedDB.open "x" @ null',
    ];
    expect(judgeWrites('stripe', writes, [pay], listed)).toEqual({
      failing: [`localStorage.setItem "allowed-key" @ ${pay}`, 'indexedDB.open "x" @ null'],
      vendor: ['localStorage.setItem "allowed-key" @ https://js.stripe.com'],
    });
    expect(judgeWrites('none', writes, [pay], listed).failing).toEqual(writes);
  });

  it.each([
    ['an unlisted key', 'localStorage.setItem "device-id" @ https://js.stripe.com'],
    [
      'the listed key in the other storage area',
      'sessionStorage.setItem "allowed-key" @ https://js.stripe.com',
    ],
    [
      'the listed key on another vendor origin',
      'localStorage.setItem "allowed-key" @ https://hooks.stripe.com',
    ],
    ['the listed key through another API', 'indexedDB.open "allowed-key" @ https://js.stripe.com'],
    ['a keyless write', 'localStorage.setItem @ https://js.stripe.com'],
  ])('failing control: %s fails under stripe', (_name, write) => {
    expect(judgeWrites('stripe', [write], [pay], listed).failing).toEqual([write]);
  });

  it('every entry of the real allowlist names an https origin, an API, a key and its purpose', () => {
    for (const entry of STRIPE_ALLOWED_VENDOR_WRITES) {
      expect(entry.origin).toMatch(/^https:\/\/[a-z.]+$/);
      expect(entry.api).toMatch(/^(localStorage|sessionStorage)\.setItem$/);
      expect(entry.key.length).toBeGreaterThan(0);
      expect(entry.purpose.length).toBeGreaterThan(10);
    }
  });
});

// T7 M-B1: the guard's `appSession` option accepts ADR-S-T7-07's refresh cookie and nothing looser (failing controls per attribute)
describe('app session cookie (ADR-S-T7-07 __Host-prom_rt)', () => {
  const APP = 'app.prometheusedu.localhost';
  const good = {
    name: APP_SESSION_COOKIE,
    domain: APP,
    expires: 2_000_000_000,
    path: '/',
    httpOnly: true,
    secure: true,
    sameSite: 'Strict' as const,
  };

  it('accepts exactly the host-only HttpOnly Secure Strict Path=/ cookie and hands every other cookie on', () => {
    const other = { name: 'x', domain: APP, expires: -1 };
    expect(judgeAppSessionCookies([good, other], APP)).toEqual({ rest: [other], problems: [] });
  });

  it('refuses a domain cookie, a wrong path, a script-readable, insecure or Lax cookie, and a second copy', () => {
    const cases = [
      { ...good, domain: '.prometheusedu.localhost' },
      { ...good, path: '/api/v1/auth' },
      { ...good, httpOnly: false },
      { ...good, secure: false },
      { ...good, sameSite: 'Lax' as const },
    ];
    for (const cookie of cases) expect(judgeAppSessionCookies([cookie], APP).problems).toHaveLength(1);
    expect(judgeAppSessionCookies([good, good], APP).problems).toEqual([
      `${APP_SESSION_COOKIE} appears 2 times`,
    ]);
  });
});
