// ADR-S-T7-09 (M-D1 item 2): per-origin headers and CSP, as the browser receives them, on every kind of response (static, proxied, edge 404, edge 400).
import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { cspFor } from '../../../../deploy/edge/matrix.mjs';
import { edgeRequest } from '../../support/edge-http.ts';
import { type OriginName } from '../../support/edge.ts';
import { resetStubs } from '../../support/edge-stubs.ts';

const HASHES = JSON.parse(
  readFileSync(new URL('../../../../apps/web-public/csp/inline-hashes.json', import.meta.url), 'utf8'),
) as { 'script-src': string[]; 'style-src': string[] };

const ORIGINS: OriginName[] = ['public', 'pay', 'app', 'ops'];
const REFERRER: Record<OriginName, string> = {
  public: 'strict-origin-when-cross-origin',
  pay: 'no-referrer',
  app: 'strict-origin-when-cross-origin',
  ops: 'no-referrer',
};
const SOME_API: Record<OriginName, string> = {
  public: '/api/v1/public/x',
  pay: '/api/v1/pay/resolve',
  app: '/api/v1/profile',
  ops: '/api/v1/admin/audit',
};
const directive = (csp: string, name: string): string[] =>
  (csp.split('; ').find((d) => d.startsWith(`${name} `)) ?? '').split(' ').slice(1);

test.beforeEach(resetStubs);

for (const origin of ORIGINS) {
  for (const [kind, path] of [
    ['static root', '/'],
    ['missing file', '/__no_such_file__.js'],
    ['proxied API', SOME_API[origin]],
    ['denied API (edge 404)', '/api/v1/dev/time-travel'],
    ['bad request (edge 400)', '/api/v1/x/%2e%2e/y'],
  ] as const) {
    test(`${origin}. ${kind}: CSP, Referrer-Policy, Permissions-Policy, nosniff, frame denial [ADR-09]`, async () => {
      const { headers } = await edgeRequest(origin, path);
      const csp = String(headers['content-security-policy']);
      expect(csp).toBe(cspFor(origin, 'local'));
      expect(headers['referrer-policy']).toBe(REFERRER[origin]);
      expect(String(headers['permissions-policy'])).toContain('geolocation=()');
      expect(headers['x-content-type-options']).toBe('nosniff');
      expect(headers['x-frame-options']).toBe('DENY');
      expect(headers['cross-origin-opener-policy']).toBe('same-origin');
      expect(
        headers['access-control-allow-origin'],
        'no CORS anywhere: same-origin API by path allow-list',
      ).toBeUndefined();
      expect(
        headers['strict-transport-security'],
        "HSTS is the prod profile's (plain HTTP locally)",
      ).toBeUndefined();
    });
  }

  test(`${origin}. CSP states the invariants an auditor greps for`, async () => {
    const csp = String((await edgeRequest(origin, '/')).headers['content-security-policy']);
    expect(csp).not.toContain('unsafe-inline');
    expect(csp).not.toContain('unsafe-eval');
    expect(csp, 'vendor origins are prod-only').not.toMatch(/https?:\/\/|wss?:\/\/|\*/);
    expect(directive(csp, 'frame-ancestors')).toEqual(["'none'"]);
    expect(directive(csp, 'object-src')).toEqual(["'none'"]);
    expect(directive(csp, 'base-uri')).toEqual(["'self'"]);
    expect(directive(csp, 'connect-src')).toEqual(["'self'"]);
    const hashed = origin === 'public' || origin === 'pay';
    expect(directive(csp, 'script-src')).toEqual(["'self'", ...(hashed ? HASHES['script-src'] : [])]);
    expect(directive(csp, 'style-src')).toEqual(["'self'", ...(hashed ? HASHES['style-src'] : [])]);
  });
}

test('pay. sends no Referer-bearing policy and the tokenised pages are not indexable', async () => {
  const shell = await edgeRequest('pay', '/p/sometoken');
  expect(shell.status).toBe(200);
  expect(shell.headers['referrer-policy']).toBe('no-referrer');
  expect(shell.headers['cache-control']).toBe('no-store');
  for (const origin of ['pay', 'app', 'ops'] as const)
    expect((await edgeRequest(origin, '/')).headers['x-robots-tag'], origin).toBe('noindex, nofollow');
  expect((await edgeRequest('public', '/az/')).headers['x-robots-tag']).toBeUndefined();
});

test('Cache-Control: hashed assets are immutable, documents are revalidated, the pay shell is never stored', async () => {
  const apexHtml = await edgeRequest('public', '/az/');
  expect(apexHtml.headers['cache-control']).toBe('no-cache');
  expect((await edgeRequest('app', '/')).headers['cache-control']).toBe('no-cache');
  expect((await edgeRequest('ops', '/')).headers['cache-control']).toBe('no-store');
  const page = await edgeRequest('public', '/az/');
  const asset = /\/_astro\/[^"']+\.(?:js|css)/.exec(page.body)?.[0];
  expect(asset, 'an /_astro asset referenced by the apex page').toBeDefined();
  expect((await edgeRequest('public', asset ?? '')).headers['cache-control']).toBe(
    'public, max-age=31536000, immutable',
  );
});

test('the browser-guard plumbing answers on every local origin (and exists nowhere else)', async () => {
  for (const origin of ORIGINS) {
    expect((await edgeRequest(origin, '/__guard/storage-probe')).status, origin).toBe(200);
    const control = await edgeRequest(origin, '/__guard-control/httponly-cookie');
    expect(String(control.headers['set-cookie'])).toContain('HttpOnly');
  }
});
