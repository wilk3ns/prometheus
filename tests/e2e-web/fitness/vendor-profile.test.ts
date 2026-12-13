// Failing controls of the guard's vendor profiles (support/vendor-profile.ts, ADR-S-T7-21 (b)): the Stripe exemption is one exact cookie
// tuple with a bounded lifetime, the request rules come from the pay. prod CSP, and a Prometheus-origin write always fails.
import { describe, expect, it } from 'vitest';
import {
  STRIPE_EXEMPT_COOKIE,
  STRIPE_FRAME_ORIGINS,
  STRIPE_PAGE_ORIGINS,
  judgeCookies,
  judgeWrites,
  offOriginAllowed,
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
  it('a Prometheus-origin write always fails; a vendor-frame write is reported under stripe only', () => {
    const writes = [
      `Storage.setItem @ ${pay}`,
      'Storage.setItem @ https://js.stripe.com',
      'indexedDB.open @ null',
    ];
    expect(judgeWrites('stripe', writes, [pay])).toEqual({
      failing: [`Storage.setItem @ ${pay}`, 'indexedDB.open @ null'],
      vendor: ['Storage.setItem @ https://js.stripe.com'],
    });
    expect(judgeWrites('none', writes, [pay]).failing).toEqual(writes);
  });
});
