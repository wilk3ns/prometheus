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

  describe('[T6-M-A1 cycle 2][H-1] timing: the event can outrun the send (0 ms), and a refused event is redelivered like Svix does', () => {
    const inner = { send: () => Promise.resolve({ providerMessageId: 're_t' }) };
    const target = { webhookUrl: 'http://127.0.0.1:1/x', secret };

    it('eventDelayMs: 0 posts on the next tick; CONTROL: the default (200 ms) has not posted by then', async () => {
      vi.useFakeTimers();
      try {
        const early: SignedMailEvent[] = [];
        const late: SignedMailEvent[] = [];
        await new SigningMailFake(inner, target, (_u, e) => (early.push(e), Promise.resolve()), {
          eventDelayMs: 0,
        }).send(mail);
        await new SigningMailFake(inner, target, (_u, e) => (late.push(e), Promise.resolve())).send(mail);
        await vi.advanceTimersByTimeAsync(0);
        expect(early).toHaveLength(1);
        expect(late).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(200);
        expect(late).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('a 503 answer is redelivered with the SAME Svix id until a 2xx; CONTROL: a 2xx is posted once', async () => {
      vi.useFakeTimers();
      try {
        const answers = [503, 503, 200];
        const posted: SignedMailEvent[] = [];
        await new SigningMailFake(
          inner,
          target,
          (_u, e) => (posted.push(e), Promise.resolve({ status: answers[posted.length - 1] })),
          { eventDelayMs: 0, retryDelayMs: 10 },
        ).send(mail);
        await vi.advanceTimersByTimeAsync(100);
        expect(posted).toHaveLength(3);
        expect(new Set(posted.map((e) => e.headers['svix-id'])).size).toBe(1);

        const once: SignedMailEvent[] = [];
        await new SigningMailFake(
          inner,
          target,
          (_u, e) => (once.push(e), Promise.resolve({ status: 200 })),
          {
            eventDelayMs: 0,
            retryDelayMs: 10,
          },
        ).send(mail);
        await vi.advanceTimersByTimeAsync(100);
        expect(once).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('redelivery is bounded (maxDeliveries) and a refused event never fails the send', async () => {
      vi.useFakeTimers();
      try {
        const posted: SignedMailEvent[] = [];
        await expect(
          new SigningMailFake(inner, target, (_u, e) => (posted.push(e), Promise.resolve({ status: 503 })), {
            eventDelayMs: 0,
            retryDelayMs: 10,
            maxDeliveries: 3,
          }).send(mail),
        ).resolves.toEqual({ providerMessageId: 're_t' });
        await vi.advanceTimersByTimeAsync(1_000);
        expect(posted).toHaveLength(3);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
