// ADR-S-T7-03 / -13 and review item MED-1 (M-D1 items 2 and 6): the parent token in `/p/<token>` never reaches an upstream, an access log or a
// Referer. The edge answers `/p/*` with the static shell itself; the shell's own API calls carry the token only in a POST body.
import { spawnSync } from 'node:child_process';
import { expect, test } from '@playwright/test';
import { edgeRequest } from '../../support/edge-http.ts';
import { originUrl } from '../../support/edge.ts';
import { resetStubs, seenByAll } from '../../support/edge-stubs.ts';

// a real capability token is 43 base64url characters (`PayToken`): the shell refuses anything else before it asks the server
const TOKEN = 'PtK7f3a9c2e41b8Qx0Zr5Lm2Nd8Vw6Ys1Ha4Jb3Uc9E';
const edgeLog = (): string =>
  spawnSync('docker', ['logs', 'prometheus-edge-1'], { encoding: 'utf8' }).stderr +
  spawnSync('docker', ['logs', 'prometheus-edge-1'], { encoding: 'utf8' }).stdout;

test.beforeEach(resetStubs);

test('GET /p/<token> is the static shell, served by the edge, and no upstream is ever asked for it', async () => {
  const reply = await edgeRequest('pay', `/p/${TOKEN}`);
  expect(reply.status).toBe(200);
  expect(reply.headers['content-type']).toContain('text/html');
  expect(reply.body).toContain('<script'); // the shell document
  expect(reply.body).not.toContain(TOKEN);
  expect(await seenByAll()).toEqual([]);
  for (const sub of ['', '/', '/a/b'])
    expect((await edgeRequest('pay', `/p/${TOKEN}${sub}`)).status).toBe(200);
  expect(await seenByAll()).toEqual([]);
});

test('MED-1: the pay. page sends no Referer upstream, and the token appears in no upstream request line', async ({
  page,
}) => {
  const resolved = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/v1/pay/resolve');
  await page.goto(originUrl('pay', `/p/${TOKEN}`));
  await resolved;
  expect(page.url(), 'the shell scrubs the address bar before any request').not.toContain(TOKEN);
  const seen = await seenByAll();
  const resolve = seen.find((s) => s.url === '/api/v1/pay/resolve');
  expect(resolve, 'the shell called the resolve route').toBeDefined();
  expect(resolve?.body).toContain(TOKEN); // the POST body is the one place the token travels
  for (const request of seen) {
    expect(request.headers['referer'], `${request.method} ${request.url}`).toBeUndefined();
    expect(request.url).not.toContain(TOKEN);
    expect(JSON.stringify(request.headers)).not.toContain(TOKEN);
  }
});

test('MED-1 control: a Referer that names /p/<token> is dropped by the edge before the upstream', async () => {
  await edgeRequest('pay', '/api/v1/pay/resolve', {
    method: 'POST',
    headers: {
      referer: `http://pay.prometheusedu.localhost:7080/p/${TOKEN}`,
      'content-type': 'application/json',
    },
    body: '{}',
  });
  const seen = await seenByAll();
  expect(seen).toHaveLength(1);
  expect(seen[0]?.headers['referer']).toBeUndefined();
});

test('the edge access log holds /p/[REDACTED], never the token, and no cookie or authorization value', async () => {
  await edgeRequest('pay', `/p/${TOKEN}`, {
    headers: { referer: `http://x/p/${TOKEN}`, cookie: 'sid=COOKIE-SECRET-1' },
  });
  await edgeRequest('public', `/api/v1/public/unsubscribe/${TOKEN}`, {
    method: 'POST',
    headers: { authorization: 'Bearer BEARER-SECRET-1' },
  });
  await new Promise((done) => setTimeout(done, 750)); // Caddy writes the access line when the response is done
  const log = edgeLog();
  expect(log).toContain('/p/[REDACTED]');
  expect(log).toContain('/api/v1/public/unsubscribe/[REDACTED]');
  for (const secret of [TOKEN, 'COOKIE-SECRET-1', 'BEARER-SECRET-1'])
    expect(log, secret).not.toContain(secret);
});

test('MED-1 (R3a): a 3DS return carrying the PaymentIntent secret in the query leaves neither the secret nor the token in the access log', async () => {
  const secret = 'pi_3Q1x_secret_Zk9Lm2Nd8Vw6';
  await edgeRequest(
    'pay',
    `/p/${TOKEN}?payment_intent=pi_3Q1x&payment_intent_client_secret=${secret}&redirect_status=succeeded`,
  );
  await edgeRequest('public', `/api/v1/public/unsubscribe/${TOKEN}?sig=${secret}`, { method: 'POST' });
  await new Promise((done) => setTimeout(done, 750));
  const log = edgeLog();
  expect(log).toContain('/p/[REDACTED]');
  for (const leaked of [secret, 'pi_3Q1x', 'redirect_status', TOKEN])
    expect(log, leaked).not.toContain(leaked);
});

test('pay. serves its own shell assets and nothing of the marketing site', async () => {
  expect((await edgeRequest('pay', '/pay/index.html')).status).toBe(200);
  for (const path of ['/', '/az/', '/az/terms/', '/index.html'])
    expect((await edgeRequest('pay', path)).status, path).toBe(404);
});
