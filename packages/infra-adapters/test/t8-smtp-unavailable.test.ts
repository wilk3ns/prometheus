import { describe, expect, it, vi } from 'vitest';
import { CapabilityUnavailableError } from '@prometheus/infra-ports';
import { SmtpMailTransport } from '../smtp/index.js';
import {
  RehearsalBotPolicy,
  UnavailableMailTransport,
  UnavailablePayments,
  UnavailableTelegram,
  UnavailableVoiceAgent,
  unavailableIdentityProvider,
} from '../unavailable/index.js';

describe('[ADR-S-T8-02] SmtpMailTransport', () => {
  const base = { host: 'smtp.mailer.example.eu', port: 587, from: 'x@y.eu', auth: undefined } as const;

  it('plaintext SMTP is allowed to local hosts only (CONTROL: REQUIRED to a public host builds)', () => {
    expect(() => new SmtpMailTransport({ ...base, tls: 'NONE_LOCAL_ONLY' })).toThrow(/local host/);
    expect(() => new SmtpMailTransport({ ...base, tls: 'REQUIRED' })).not.toThrow();
    expect(() => new SmtpMailTransport({ ...base, host: 'mailpit', tls: 'NONE_LOCAL_ONLY' })).not.toThrow();
  });

  it('an unreadable CA file fails at construction, not at the first send', () => {
    expect(
      () => new SmtpMailTransport({ ...base, tls: 'REQUIRED', caPath: 'C:/definitely/not/here.pem' }),
    ).toThrow();
  });
});

describe('[ADR-S-T8-01] the unavailable adapters only refuse', () => {
  const unavailable = async (promise: Promise<unknown>): Promise<string> => {
    try {
      await promise;
      return 'RESOLVED';
    } catch (error) {
      return error instanceof CapabilityUnavailableError ? error.code : 'OTHER';
    }
  };

  it('voice refuses every call, verifies no callback, and has no ledger identity of its own', async () => {
    const voice = new UnavailableVoiceAgent();
    expect(await unavailable(voice.mintConversationToken({} as never))).toBe('VOICE_UNAVAILABLE');
    expect(await unavailable(voice.getConversationFacts('c'))).toBe('VOICE_UNAVAILABLE');
    expect(await unavailable(voice.deleteConversation('c'))).toBe('VOICE_UNAVAILABLE');
    expect(voice.verifyPostCallHmac('{}', 'sig', Date.now())).toBe(false);
    expect([voice.ledgerProvider, voice.ledgerFamily, voice.voiceRegion]).toEqual([
      'unavailable',
      'replay',
      'GLOBAL',
    ]);
  });

  it('payments refuse every call and no webhook signature is ever valid', async () => {
    const payments = new UnavailablePayments();
    expect(await unavailable(payments.createPaymentIntent({} as never))).toBe('PAYMENTS_UNAVAILABLE');
    expect(await unavailable(payments.createRefund({} as never))).toBe('PAYMENTS_UNAVAILABLE');
    expect(payments.verifyStripeWebhook('{}', 't=1,v1=abc', Date.now())).toBeUndefined();
  });

  it('mail, Telegram and OIDC providers refuse with their own code', async () => {
    expect(await unavailable(new UnavailableMailTransport().send({} as never))).toBe('EMAIL_UNAVAILABLE');
    expect(await unavailable(new UnavailableTelegram().sendMessage())).toBe('TELEGRAM_UNAVAILABLE');
    for (const provider of ['GOOGLE', 'APPLE'] as const) {
      const idp = unavailableIdentityProvider(provider);
      expect(idp.provider).toBe(provider);
      expect(await unavailable(idp.verifyIdToken('token'))).toBe('IDENTITY_PROVIDER_UNAVAILABLE');
    }
  });

  it('the rehearsal bot policy passes every check and logs the disabled protection exactly once, at construction', async () => {
    const log = vi.fn();
    const policy = new RehearsalBotPolicy(log);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({ event: 'BOT_PROTECTION_DISABLED' });
    expect(await policy.verify({} as never)).toBe(true);
    expect(await policy.verify({} as never)).toBe(true);
    expect(log).toHaveBeenCalledTimes(1);
  });
});
