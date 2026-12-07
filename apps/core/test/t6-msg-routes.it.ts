import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { signSvix } from '../src/modules/msg/index.js';
import { openHarness, type Harness } from './support/core-it.js';

/** [T6-M-A1][F-19] the msg HTTP surface through the real app: vendor-authenticated webhook (RAW-body Svix signature), public one-click unsubscribe. */
describe('[T6-M-A1] msg routes', () => {
  let h: Harness;
  const secret = readFileSync(join(process.env['SECRETS_DIR'] ?? '', 'resend_webhook_secret'), 'utf8').trim();
  beforeAll(async () => {
    h = await openHarness();
  });
  afterAll(async () => {
    await h?.close();
  });

  const post = (body: string, headers: Record<string, string>) =>
    h.app.request('/api/v1/webhooks/email/events', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body,
    });
  const signed = (body: string, id = 'msg_route_1', ts = Math.floor(Date.now() / 1000)) => ({
    'svix-id': id,
    'svix-timestamp': String(ts),
    'svix-signature': signSvix(secret, id, ts, body),
  });
  const body = JSON.stringify({
    type: 'email.delivered',
    data: { email_id: 're_none', to: ['nobody@example.test'] },
  });

  it('a correctly signed event for an unknown message is a 200 UNKNOWN_MESSAGE; no signature, a wrong secret and a stale timestamp are 401', async () => {
    const ok = await post(body, signed(body, `msg_${Date.now()}`));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ outcome: 'UNKNOWN_MESSAGE' });
    expect((await post(body, {})).status).toBe(401);
    expect(
      (
        await post(body, {
          ...signed(body),
          'svix-signature': signSvix('whsec_AAAA', 'msg_route_1', 1, body),
        })
      ).status,
    ).toBe(401);
    expect((await post(body, signed(body, 'msg_old', Math.floor(Date.now() / 1000) - 400))).status).toBe(401);
  });

  it('the body limit is enforced before the signature (an oversized body is refused)', async () => {
    const big = JSON.stringify({ type: 'email.delivered', pad: 'x'.repeat(70 * 1024) });
    expect((await post(big, signed(big))).status).toBeGreaterThanOrEqual(400);
  });

  it('a forged unsubscribe token is a uniform 404; the route needs no session', async () => {
    const res = await h.app.request('/api/v1/public/unsubscribe/forged.token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'List-Unsubscribe=One-Click',
    });
    expect(res.status).toBe(404);
  });
});
