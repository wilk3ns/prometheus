import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminSql } from '@prometheus/db/testing';
import { HmacRecipientHasher, signSvix } from '../src/modules/msg/index.js';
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

  it('[H-1] an event for a message whose send is in flight is a 503 (the provider retries) and ledgers nothing; once the id is recorded the very same event applies (CONTROL: with no send in flight an unmatched event stays a terminal 200)', async () => {
    const hasher = new HmacRecipientHasher(
      Buffer.from(
        readFileSync(join(process.env['SECRETS_DIR'] ?? '', 'msg_recipient_hmac_key'), 'utf8').trim(),
        'base64url',
      ),
    );
    const email = `inflight.${randomUUID().slice(0, 8)}@example.test`;
    const id = randomUUID();
    const providerId = `re_${id.slice(0, 12)}`;
    const svixId = `msg_${randomUUID()}`;
    const event = JSON.stringify({ type: 'email.delivered', data: { email_id: providerId, to: [email] } });
    const ledger = (): string =>
      adminSql(`SELECT count(*) FROM msg.email_webhook_event WHERE provider_event_id = '${svixId}'`);
    adminSql(
      `INSERT INTO msg.outbox (id, idempotency_key, recipient_role, channel, purpose, recipient_hmac, template_key, locale, payload_json, status, attempts, next_attempt_at)
       VALUES ('${id}', 'it-route:${id}', 'APPLICANT', 'EMAIL', 'TRANSACTIONAL', '${hasher.hash(email)}', 'msg.portal_check_reminder', 'en', '{}', 'SENDING', 1, now() + interval '5 minutes')`,
    );
    try {
      expect((await post(event, signed(event, svixId))).status).toBe(503);
      expect(ledger()).toBe('0');
      adminSql(
        `UPDATE msg.outbox SET status = 'SENT', provider_message_id = '${providerId}', sent_at = now(), next_attempt_at = NULL WHERE id = '${id}'`,
      );
      const retried = await post(event, signed(event, svixId));
      expect(retried.status).toBe(200);
      expect(await retried.json()).toEqual({ outcome: 'APPLIED' });
      expect(adminSql(`SELECT status FROM msg.outbox WHERE id = '${id}'`)).toBe('DELIVERED');
      expect(ledger()).toBe('1');
      // control: the same shape of event for an address nobody is sending to is terminal
      const nobody = JSON.stringify({
        type: 'email.delivered',
        data: { email_id: 're_nobody', to: [`nobody.${id}@example.test`] },
      });
      expect((await post(nobody, signed(nobody, `msg_${randomUUID()}`))).status).toBe(200);
    } finally {
      adminSql(`DELETE FROM msg.outbox WHERE id = '${id}'`);
    }
  });
});
