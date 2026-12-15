// E-1 (ADR-S-T7-15, ENG-T7 1.1(4)): do `*.prometheusedu.localhost` origins over PLAIN HTTP give Chromium a secure context, `__Host-` cookies and WebAuthn?
// If this file fails on a host, the fallback is `tls internal` + an SPKI allow-list (report it; do not weaken the origins). The controls prove the
// assertions can fail: the same page under a `.test` name is not a secure context, stores no `__Host-` cookie and has no `navigator.credentials`.
import { expect, test, type Page } from '@playwright/test';
import { HOST, originUrl, type OriginName } from '../../support/edge.ts';
import { resetStubs, seenBy } from '../../support/edge-stubs.ts';

const ORIGINS: OriginName[] = ['public', 'pay', 'app', 'ops'];

test.beforeEach(resetStubs);

for (const origin of ORIGINS) {
  test(`${origin}.: isSecureContext, a real Origin, no cookie or storage`, async ({ page, context }) => {
    await page.goto(originUrl(origin, origin === 'public' ? '/az/' : '/'));
    expect(await page.evaluate(() => window.isSecureContext)).toBe(true);
    expect(await page.evaluate(() => location.origin)).toBe(
      `http://${HOST[origin]}:${new URL(page.url()).port}`,
    );
    expect(await page.evaluate(() => typeof navigator.credentials?.create)).toBe('function');
    expect(await context.cookies()).toEqual([]);
  });
}

/** [origin, path that makes the stub of the right upstream set its session cookie, cookie name] */
const SESSION: Array<[OriginName, string, string]> = [
  ['app', '/api/v1/auth/__stub/cookie', '__Host-prom_rt'],
  ['ops', '/api/v1/admin/__stub/cookie', '__Host-ops_session'],
];

for (const [origin, path, name] of SESSION) {
  test(`${origin}.: a ${name} cookie (Secure, HttpOnly, Strict, Path=/) round-trips over plain HTTP through the edge`, async ({
    page,
    context,
  }) => {
    await page.goto(originUrl(origin, '/'));
    const set = await page.evaluate(async (p) => (await fetch(p)).status, path);
    expect(set).toBe(200);
    const stored = (await context.cookies()).filter((c) => c.name === name);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      secure: true,
      httpOnly: true,
      sameSite: 'Strict',
      path: '/',
      domain: HOST[origin],
    });
    expect(await page.evaluate(() => document.cookie), 'HttpOnly: invisible to script').toBe('');

    const upstream = origin === 'app' ? 'core' : 'ops-api';
    await page.evaluate(async (p) => (await fetch(p.replace('cookie', 'echo'))).status, path);
    const echoed = (await seenBy(upstream)).find((s) => s.url.endsWith('/__stub/echo'));
    expect(echoed?.headers['cookie']).toBe(`${name}=session-${upstream}`);
  });

  test(`${origin}.: the cookie is host-only: it is not sent to a sibling origin`, async ({
    page,
    context,
  }) => {
    await page.goto(originUrl(origin, '/'));
    await page.evaluate(async (p) => (await fetch(p)).status, path);
    expect((await context.cookies(originUrl('pay'))).filter((c) => c.name === name)).toEqual([]);
    expect(
      (await context.cookies(originUrl(origin === 'app' ? 'ops' : 'app'))).filter((c) => c.name === name),
    ).toEqual([]);
  });
}

test.describe('WebAuthn on ops. (virtual authenticator over CDP)', () => {
  async function authenticator(
    page: Page,
  ): Promise<{ credentials: () => Promise<Array<{ rpId?: string }>> }> {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
    return {
      credentials: async () => (await cdp.send('WebAuthn.getCredentials', { authenticatorId })).credentials,
    };
  }

  // a plain function of its argument: Playwright serialises the function, not its closure
  const create = async (rpId: string): Promise<{ ok: boolean; id: string; error?: string }> =>
    navigator.credentials
      .create({
        publicKey: {
          challenge: new Uint8Array(32),
          rp: { id: rpId, name: 'Prometheus ops (E-1)' },
          user: { id: new Uint8Array(16), name: 'e1@example.test', displayName: 'E-1' },
          pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
          authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
        },
      })
      .then((c) => (c ? { ok: true, id: c.id } : { ok: false, id: '' }))
      .catch((e: unknown) => ({ ok: false, id: '', error: e instanceof DOMException ? e.name : String(e) }));

  test('create and get with rpId ops.prometheusedu.localhost', async ({ page }) => {
    await page.goto(originUrl('ops', '/'));
    const auth = await authenticator(page);
    const made = await page.evaluate(create, HOST.ops);
    expect(made.ok, JSON.stringify(made)).toBe(true);
    expect((await auth.credentials()).map((c) => c.rpId)).toEqual([HOST.ops]);

    const got = await page.evaluate(
      async ({ id, rpId }) => {
        const raw = Uint8Array.from(atob(id.replaceAll('-', '+').replaceAll('_', '/')), (ch) =>
          ch.charCodeAt(0),
        );
        const assertion = await navigator.credentials.get({
          publicKey: {
            challenge: new Uint8Array(32),
            rpId,
            allowCredentials: [{ type: 'public-key', id: raw }],
            userVerification: 'required',
          },
        });
        return assertion?.id === id;
      },
      { id: made.id, rpId: HOST.ops },
    );
    expect(got).toBe(true);
  });

  test("a credential cannot be created for a sibling origin's rpId (the passkey is bound to ops.)", async ({
    page,
  }) => {
    await page.goto(originUrl('ops', '/'));
    await authenticator(page);
    for (const rpId of [HOST.app, 'evil.example']) {
      const made = await page.evaluate(create, rpId);
      expect(made, rpId).toMatchObject({ ok: false, error: 'SecurityError' });
    }
  });
});

test.describe('failing control: the same assertions under a name that is NOT a secure context', () => {
  const CONTROL = 'http://ops.prometheusedu.test:7080/';

  test('.test: not a secure context, no __Host- cookie stored, no WebAuthn', async ({ page, context }) => {
    // the document is fulfilled in the browser (no DNS, no edge): only the NAME differs from the passing cases above
    await page.route('http://ops.prometheusedu.test:7080/**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === '/cookie')
        return route.fulfill({
          status: 200,
          headers: {
            'content-type': 'text/plain',
            'set-cookie': '__Host-ops_session=x; Path=/; Secure; HttpOnly; SameSite=Strict',
          },
          body: 'ok',
        });
      return route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: '<!doctype html><title>control</title>',
      });
    });
    await page.goto(CONTROL);
    expect(await page.evaluate(() => window.isSecureContext)).toBe(false);
    expect(await page.evaluate(() => typeof navigator.credentials)).toBe('undefined');
    await page.evaluate(() => fetch('/cookie').then((r) => r.status));
    expect((await context.cookies(CONTROL)).filter((c) => c.name.startsWith('__Host-'))).toEqual([]);
  });
});
