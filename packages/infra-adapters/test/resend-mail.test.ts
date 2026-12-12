import { afterEach, describe, expect, it, vi } from 'vitest';
import { MailDeliveryError } from '@prometheus/infra-ports/mail';
import { ResendMailTransport } from '../mail/index.js';

const mail = {
  to: 'a@example.test',
  subject: 's',
  html: '<p>x</p>',
  language: 'en',
  idempotencyKey: 'k1',
} as const;

const respond = (status: number, body: unknown): void => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(() => Promise.resolve(new Response(JSON.stringify(body), { status }))),
  );
};
afterEach(() => vi.unstubAllGlobals());
const sentBody = (call: number): string => {
  const body = vi.mocked(fetch).mock.calls[call]?.[1]?.body;
  if (typeof body !== 'string') throw new Error('the adapter sends a JSON string body');
  return body;
};

/** [T6-M-A1][TC-19 F-19] the production mail port answers with the provider message id the webhooks are matched on. */
describe('ResendMailTransport', () => {
  it('returns the provider message id and sends the idempotency key', async () => {
    respond(200, { id: 're_abc123' });
    const t = new ResendMailTransport('key', 'Prom <no-reply@example.test>');
    expect(await t.send(mail)).toEqual({ providerMessageId: 're_abc123' });
    const [, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>)['idempotency-key']).toBe('k1');
  });

  it('a marketing mail adds List-Unsubscribe and the one-click Post header; a transactional one does not', async () => {
    respond(200, { id: 're_1' });
    const t = new ResendMailTransport('key', 'f@example.test');
    await t.send({ ...mail, listUnsubscribeUrl: 'https://app.example.test/u/tok' });
    const sent = JSON.parse(sentBody(0)) as {
      headers: Record<string, string>;
    };
    expect(sent.headers['List-Unsubscribe']).toBe('<https://app.example.test/u/tok>');
    expect(sent.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    await t.send(mail);
    const plain = JSON.parse(sentBody(1)) as {
      headers: Record<string, string>;
    };
    expect(plain.headers).not.toHaveProperty('List-Unsubscribe');
  });

  it('an accepted answer without an id is a TRANSIENT MailDeliveryError (never permanent), as is any HTTP refusal', async () => {
    const t = new ResendMailTransport('key', 'f@example.test');
    for (const [status, body] of [
      [200, {}],
      [200, { id: 7 }],
      [422, { message: 'bad' }],
    ] as const) {
      respond(status, body);
      const error = await t.send(mail).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(MailDeliveryError);
      expect((error as MailDeliveryError).permanent).toBe(false);
    }
  });
});
