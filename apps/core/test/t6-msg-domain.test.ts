import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { MAX_ATTEMPTS, retryDelayMs } from '../src/modules/msg/domain/backoff.js';
import { decideSend, type GateFacts } from '../src/modules/msg/domain/gate.js';
import { parseDeliveryEvent } from '../src/modules/msg/domain/resend-events.js';
import { signSvix, verifySvix } from '../src/modules/msg/domain/svix.js';
import { signUnsubscribeToken, verifyUnsubscribeToken } from '../src/modules/msg/domain/unsubscribe-token.js';
import { AesGcmSealing } from '../src/modules/msg/infra/aes-seal.js';
import { HmacRecipientHasher } from '../src/modules/msg/infra/hmac-hasher.js';

const marketing = (over: Partial<GateFacts> = {}): GateFacts => ({
  purpose: 'MARKETING',
  channel: 'EMAIL',
  latestMarketingConsent: true,
  emailSuppressed: false,
  listUnsubscribe: true,
  ...over,
});

/** [T6-M-A1][TC-20 section 4 / FO-T6-3] the send-time gate: consent, withdrawal, suppression, List-Unsubscribe; NO age gate. */
describe('[T6-M-A1] decideSend (MARKETING keeps consent / withdrawal / suppression / unsubscribe, drops the minor gate)', () => {
  it('consented -> send; never answered or withdrawn -> refused; suppressed -> refused; no List-Unsubscribe -> refused', () => {
    expect(decideSend(marketing())).toEqual({ send: true });
    expect(decideSend(marketing({ latestMarketingConsent: null }))).toEqual({
      send: false,
      reason: 'MARKETING_CONSENT_MISSING',
    });
    expect(decideSend(marketing({ latestMarketingConsent: false }))).toEqual({
      send: false,
      reason: 'MARKETING_CONSENT_WITHDRAWN',
    });
    expect(decideSend(marketing({ emailSuppressed: true }))).toEqual({
      send: false,
      reason: 'EMAIL_SUPPRESSED',
    });
    expect(decideSend(marketing({ listUnsubscribe: false }))).toEqual({
      send: false,
      reason: 'MARKETING_WITHOUT_UNSUBSCRIBE',
    });
  });

  it('the facts carry no age, so a minor with consent is sent exactly like an adult (control: a re-added minor predicate would refuse case 1)', () => {
    expect(Object.keys(marketing())).not.toContain('isMinor');
    const withMinorGate = (f: GateFacts, isMinor: boolean) => (isMinor ? { send: false } : decideSend(f));
    expect(decideSend(marketing()).send).toBe(true);
    expect(withMinorGate(marketing(), true).send).toBe(false);
  });

  it('non-marketing purposes need no consent, only the deliverability suppression', () => {
    for (const purpose of ['TRANSACTIONAL', 'SECURITY', 'DISCREPANCY', 'FEEDBACK'] as const) {
      expect(
        decideSend(marketing({ purpose, latestMarketingConsent: null, listUnsubscribe: false })).send,
      ).toBe(true);
      expect(decideSend(marketing({ purpose, emailSuppressed: true })).send).toBe(false);
    }
  });
});

describe('[T6-M-A1] retry schedule', () => {
  it('30 s, 2 m, 10 m, 1 h, then hourly, and the 20th failure is terminal', () => {
    expect([1, 2, 3, 4, 5, 19].map((n) => retryDelayMs(n))).toEqual([
      30_000, 120_000, 600_000, 3_600_000, 3_600_000, 3_600_000,
    ]);
    expect(retryDelayMs(MAX_ATTEMPTS)).toBeNull();
    expect(() => retryDelayMs(0)).toThrow(RangeError);
  });
});

describe('[T6-M-A1] Svix signature (TC-19 F-19)', () => {
  const secret = `whsec_${randomBytes(24).toString('base64')}`;
  const body = JSON.stringify({
    type: 'email.delivered',
    data: { email_id: 're_1', to: ['a@example.test'] },
  });
  const now = 1_800_000_000;
  const headers = (over: Partial<{ id: string; ts: number; sig: string }> = {}) => ({
    id: over.id ?? 'msg_1',
    timestamp: String(over.ts ?? now),
    signature: over.sig ?? signSvix(secret, over.id ?? 'msg_1', over.ts ?? now, body),
  });

  it('accepts a fresh correct signature, also among several (rotation)', () => {
    expect(verifySvix(secret, headers(), body, now)).toBe('OK');
    expect(
      verifySvix(
        secret,
        headers({ sig: `v1,AAAA ${signSvix(secret, 'msg_1', now, body)}` }),
        body,
        now + 299,
      ),
    ).toBe('OK');
  });

  it('refuses a stale timestamp, a wrong signature, a tampered body, a missing header and an oversized body', () => {
    expect(verifySvix(secret, headers(), body, now + 301)).toBe('STALE');
    expect(verifySvix(secret, headers({ sig: 'v1,AAAA' }), body, now)).toBe('BAD_SIGNATURE');
    expect(verifySvix(secret, headers(), `${body} `, now)).toBe('BAD_SIGNATURE');
    expect(verifySvix(secret, { id: undefined, timestamp: '1', signature: 'v1,x' }, body, now)).toBe(
      'MALFORMED',
    );
    expect(verifySvix(secret, headers(), 'x'.repeat(64 * 1024 + 1), now)).toBe('TOO_LARGE');
  });
});

describe('[T6-M-A1] Resend delivery events', () => {
  const ev = (type: string, extra: object = {}) =>
    JSON.stringify({ type, data: { email_id: 're_9', to: ['Bounce+X@Example.test'], ...extra } });
  it('maps the event types, normalises the recipient and treats only Permanent bounces as hard', () => {
    expect(parseDeliveryEvent(ev('email.delivered'))).toMatchObject({
      kind: 'DELIVERED',
      providerMessageId: 're_9',
      recipient: 'bounce+x@example.test',
    });
    expect(
      parseDeliveryEvent(ev('email.bounced', { bounce: { type: 'Permanent', subType: 'General' } })),
    ).toMatchObject({ kind: 'BOUNCED_HARD', diagnostic: 'General' });
    expect(parseDeliveryEvent(ev('email.bounced', { bounce: { type: 'Transient' } })).kind).toBe(
      'BOUNCED_SOFT',
    );
    expect(parseDeliveryEvent(ev('email.complained')).kind).toBe('COMPLAINT');
    expect(parseDeliveryEvent(ev('email.delivery_delayed')).kind).toBe('DEFERRED');
    expect(parseDeliveryEvent(ev('email.opened')).kind).toBe('IGNORED');
    expect(parseDeliveryEvent('not json').kind).toBe('IGNORED');
    expect(parseDeliveryEvent(JSON.stringify({ type: 'email.delivered', data: {} })).kind).toBe('IGNORED');
  });
});

describe('[T6-M-A1] one-click unsubscribe token', () => {
  const key = randomBytes(32);
  it('round-trips; a tampered, foreign-key or malformed token is refused', () => {
    const token = signUnsubscribeToken(key, { applicantId: 'a-1', channel: 'EMAIL' });
    expect(verifyUnsubscribeToken(key, token)).toEqual({ applicantId: 'a-1', channel: 'EMAIL' });
    expect(verifyUnsubscribeToken(randomBytes(32), token)).toBeUndefined();
    expect(verifyUnsubscribeToken(key, `${token}x`)).toBeUndefined();
    expect(verifyUnsubscribeToken(key, 'nodot')).toBeUndefined();
    expect(verifyUnsubscribeToken(key, `${token}.extra`)).toBeUndefined();
  });
});

describe('[T6-M-A1][F-34] AES-256-GCM recipient sealing', () => {
  const k1 = randomBytes(32);
  const k2 = randomBytes(32);
  const idA = '11111111-1111-4111-8111-111111111111';
  const idB = '22222222-2222-4222-8222-222222222222';
  it('opens only under its own outbox id (AAD), opens old keys after a rotation, never twice the same ciphertext', () => {
    const seal = new AesGcmSealing(new Map([[1, k1]]), 1);
    const env = seal.seal('parent@example.test', idA);
    expect(seal.open(env, idA)).toBe('parent@example.test');
    expect(() => seal.open(env, idB)).toThrow(); // a ciphertext moved to another row does not open
    expect(seal.seal('parent@example.test', idA).equals(env)).toBe(false);
    const rotated = new AesGcmSealing(
      new Map([
        [1, k1],
        [2, k2],
      ]),
      2,
    );
    expect(rotated.open(env, idA)).toBe('parent@example.test');
    expect(rotated.open(rotated.seal('x@example.test', idB), idB)).toBe('x@example.test');
    const tampered = Buffer.from(env);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 1;
    expect(() => seal.open(tampered, idA)).toThrow();
  });
  it('the recipient hash is case- and whitespace-insensitive and keyed', () => {
    const h = new HmacRecipientHasher(randomBytes(32));
    expect(h.hash(' A@Example.test ')).toBe(h.hash('a@example.test'));
    expect(new HmacRecipientHasher(randomBytes(32)).hash('a@example.test')).not.toBe(
      h.hash('a@example.test'),
    );
  });
});
