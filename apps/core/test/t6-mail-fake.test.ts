import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { SigningMailFake, signedMailEvent, type SignedMailEvent } from '@prometheus/infra-adapters/local';
import { parseDeliveryEvent } from '../src/modules/msg/domain/resend-events.js';
import { verifySvix } from '../src/modules/msg/domain/svix.js';

const secret = `whsec_${randomBytes(24).toString('base64')}`;
const mail = { to: 'a@example.test', subject: 's', html: 'h', language: 'en', idempotencyKey: 'k' } as const;

/** [T6-M-A1b][F-19] the local provider fake signs exactly what the msg module verifies, and answers bounce+ addresses with a Permanent bounce. */
describe('local mail event fake (MAIL_FAKE_EVENTS=auto)', () => {
  it('a signed event verifies with the msg verifier and parses; a different secret does not verify (control)', () => {
    const e = signedMailEvent(secret, 'email.delivered', 're_1', 'a@example.test');
    const h = {
      id: e.headers['svix-id'],
      timestamp: e.headers['svix-timestamp'],
      signature: e.headers['svix-signature'],
    };
    expect(verifySvix(secret, h, e.body, Math.floor(Date.now() / 1000))).toBe('OK');
    expect(
      verifySvix(`whsec_${randomBytes(24).toString('base64')}`, h, e.body, Math.floor(Date.now() / 1000)),
    ).toBe('BAD_SIGNATURE');
    expect(parseDeliveryEvent(e.body)).toMatchObject({ kind: 'DELIVERED', providerMessageId: 're_1' });
  });

  it.each([
    ['a@example.test', 'DELIVERED'],
    ['bounce+case1@example.test', 'BOUNCED_HARD'],
  ])(
    '%s -> %s after the provider accepted the message; the send result is the inner one',
    async (to, kind) => {
      vi.useFakeTimers();
      const posted: SignedMailEvent[] = [];
      const fake = new SigningMailFake(
        { send: () => Promise.resolve({ providerMessageId: 're_9' }) },
        { webhookUrl: 'http://127.0.0.1:1/x', secret },
        (_url, e) => (posted.push(e), Promise.resolve()),
      );
      expect(await fake.send({ ...mail, to })).toEqual({ providerMessageId: 're_9' });
      await vi.advanceTimersByTimeAsync(300);
      vi.useRealTimers();
      expect(parseDeliveryEvent(posted[0]?.body ?? '')).toMatchObject({
        kind,
        providerMessageId: 're_9',
        recipient: to,
      });
    },
  );

  it('an unreachable webhook never fails the send', async () => {
    const fake = new SigningMailFake(
      { send: () => Promise.resolve({ providerMessageId: 're_1' }) },
      { webhookUrl: 'http://127.0.0.1:1/x', secret },
      () => Promise.reject(new Error('down')),
    );
    await expect(fake.send(mail)).resolves.toEqual({ providerMessageId: 're_1' });
  });
});
