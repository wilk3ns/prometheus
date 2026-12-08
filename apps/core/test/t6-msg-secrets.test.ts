import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { SecretNotFoundError, type SecretsPort } from '@prometheus/infra-ports';
import { WeakSecretError, readMsgSecrets } from '../src/composition/msg-secrets.js';
import { msgSecretsWith, type MsgSecretName } from './support/msg-secrets.js';

const b64u = (bytes: Buffer): string => bytes.toString('base64url');

/** [T6-M-A1 cycle 2, reviewer M-3] the msg secrets fail closed: an empty, short, repeated or placeholder key must never sign or seal anything. */
describe('[T6-M-A1][M-3] readMsgSecrets', () => {
  it('CONTROL: four CSPRNG secrets are accepted and decoded to the sizes the primitives need', async () => {
    const s = await readMsgSecrets(msgSecretsWith());
    expect(s.recipientHmacKey.length).toBe(32);
    expect(s.recipientSealKey.length).toBe(32);
    expect(s.unsubscribeKey.length).toBe(32);
    expect(s.resendWebhookSecret.startsWith('whsec_')).toBe(true);
    expect(s.complianceDigestKey.length).toBeGreaterThanOrEqual(32);
  });

  const weak: ReadonlyArray<[string, MsgSecretName, string, RegExp]> = [
    ['empty unsubscribe key', 'unsubscribe_token_key', '', /at least 32 bytes/],
    ['31-byte unsubscribe key', 'unsubscribe_token_key', b64u(randomBytes(31)), /at least 32 bytes/],
    ['short hmac key', 'msg_recipient_hmac_key', b64u(randomBytes(16)), /at least 32 bytes/],
    ['single repeated byte (unsubscribe)', 'unsubscribe_token_key', b64u(Buffer.alloc(32, 0x61)), /repeated/],
    ['all-zero key (hmac)', 'msg_recipient_hmac_key', b64u(Buffer.alloc(32)), /repeated/],
    [
      'short repeating block',
      'unsubscribe_token_key',
      b64u(Buffer.from('abcdabcdabcdabcdabcdabcdabcdabcd')),
      /repeated|typed text/,
    ],
    [
      'ascending bytes',
      'unsubscribe_token_key',
      b64u(Buffer.from(Array.from({ length: 32 }, (_, i) => i + 7))),
      /sequence/,
    ],
    [
      'a typed phrase, base64url-encoded',
      'unsubscribe_token_key',
      b64u(Buffer.from('correct horse battery staple!!')),
      /typed text|at least/,
    ],
    [
      'placeholder word',
      'unsubscribe_token_key',
      'changeme-changeme-changeme-changeme-changeme',
      /placeholder/,
    ],
    [
      'placeholder word (example)',
      'msg_recipient_hmac_key',
      `example${b64u(randomBytes(32))}`,
      /placeholder/,
    ],
    ['not base64url', 'unsubscribe_token_key', `${b64u(randomBytes(32))}!!`, /not base64url/],
    ['empty whsec', 'resend_webhook_secret', '', /at least 24 bytes/],
    ['bare whsec_ prefix', 'resend_webhook_secret', 'whsec_', /at least 24 bytes/],
    [
      '23-byte whsec',
      'resend_webhook_secret',
      `whsec_${randomBytes(23).toString('base64')}`,
      /at least 24 bytes/,
    ],
    [
      'placeholder whsec',
      'resend_webhook_secret',
      'whsec_cGxhY2Vob2xkZXI=',
      /at least 24 bytes|placeholder|typed text/,
    ],
    [
      'repeated-byte whsec',
      'resend_webhook_secret',
      `whsec_${Buffer.alloc(32, 0x41).toString('base64')}`,
      /repeated/,
    ],
    [
      'seal key of the wrong length',
      'msg_recipient_seal_key_1',
      randomBytes(31).toString('hex'),
      /at least 32 bytes/,
    ],
    [
      'seal key longer than 32 bytes',
      'msg_recipient_seal_key_1',
      randomBytes(33).toString('hex'),
      /exactly 32 bytes/,
    ],
    ['short compliance digest key', 'compliance_digest_key', b64u(randomBytes(16)), /at least 32 bytes/],
    ['repeated compliance digest key', 'compliance_digest_key', b64u(Buffer.alloc(32, 0x61)), /repeated/],
    ['placeholder compliance digest key', 'compliance_digest_key', 'changeme'.repeat(6), /placeholder/],
    ['seal key not hex', 'msg_recipient_seal_key_1', 'z'.repeat(64), /not hex/],
    ['zero seal key', 'msg_recipient_seal_key_1', '00'.repeat(32), /repeated/],
  ];

  it.each(weak)('%s is refused, naming the secret and never its value', async (_label, name, value, why) => {
    const error = await readMsgSecrets(msgSecretsWith({ [name]: value })).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(WeakSecretError);
    const message = (error as Error).message;
    expect(message.startsWith(`${name}:`)).toBe(true);
    expect(message).toMatch(why);
    expect(message).toMatch(/regenerate the key/);
    if (value.length > 8) expect(message).not.toContain(value);
  });

  it('a missing secret is the secrets port error, not a silent default', async () => {
    const ports = msgSecretsWith();
    const without: SecretsPort = {
      getSecret: (name) =>
        name === 'unsubscribe_token_key'
          ? Promise.reject(new SecretNotFoundError(name))
          : ports.getSecret(name),
    };
    await expect(readMsgSecrets(without)).rejects.toBeInstanceOf(SecretNotFoundError);
  });
});
