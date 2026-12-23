import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { SecretNotFoundError, type SecretsPort } from '@prometheus/infra-ports';
import { readMsgSecrets } from '../src/composition/msg-secrets.js';
import { drawToken } from '../src/composition/prod-secret-set.js';
import { WeakSecretError } from '../src/composition/weak-secret.js';
import { msgSecretsWith, type MsgSecretName } from './support/msg-secrets.js';
import { PERF_GATE } from './support/perf-gate.js';

const b64u = (bytes: Buffer): string => bytes.toString('base64url');
/** The msg keys `selfhost:init` draws as 32 bytes of base64url (the seal key is hex, which spells no word). */
const GENERATED_MSG_KEYS = {
  msg_recipient_hmac_key: true,
  unsubscribe_token_key: true,
  reminder_mute_key: true,
  compliance_digest_key: true,
  telegram_webhook_secret: true,
  telegram_callback_hmac_key: true,
} as const;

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

  it('CONTROL [T6-M-A2]: the Telegram secrets are accepted and decoded (secret token, callback key, two distinct bot tokens)', async () => {
    const s = await readMsgSecrets(msgSecretsWith());
    expect(s.telegramWebhookSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(s.telegramCallbackKey.length).toBe(32);
    expect(s.telegramBotToken).toMatch(/^\d{9}:[A-Za-z0-9_-]{35}$/);
    expect(s.opsAlertBotToken).not.toBe(s.telegramBotToken);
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
    // [T6-M-A2] the Telegram secrets fail closed like every other (DECISIONS 2026-12-09: a placeholder never ships)
    ['empty telegram webhook secret', 'telegram_webhook_secret', '', /at least 32 bytes/],
    ['short telegram webhook secret', 'telegram_webhook_secret', b64u(randomBytes(16)), /at least 32 bytes/],
    ['placeholder telegram webhook secret', 'telegram_webhook_secret', 'changeme'.repeat(6), /placeholder/],
    [
      'telegram webhook secret outside A-Za-z0-9_-',
      'telegram_webhook_secret',
      `${b64u(randomBytes(32))}+`,
      /not base64url/,
    ],
    [
      'telegram webhook secret with = padding (Telegram allows A-Za-z0-9_- only)',
      'telegram_webhook_secret',
      `${b64u(randomBytes(32))}=`,
      /not base64url/,
    ],
    [
      'telegram webhook secret longer than Telegram accepts',
      'telegram_webhook_secret',
      b64u(randomBytes(200)),
      /longer than Telegram/,
    ],
    ['short callback key', 'telegram_callback_hmac_key', b64u(randomBytes(31)), /at least 32 bytes/],
    ['repeated callback key', 'telegram_callback_hmac_key', b64u(Buffer.alloc(32, 9)), /repeated/],
    ['empty bot token', 'telegram_bot_token', '', /not a Telegram bot token/],
    ['placeholder bot token', 'telegram_bot_token', 'placeholder', /not a Telegram bot token/],
    [
      'bot token with a placeholder secret part',
      'telegram_bot_token',
      '123456789:placeholderplaceholderplaceholder',
      /placeholder/,
    ],
    [
      'bot token with a repeated secret part',
      'telegram_bot_token',
      `123456789:${'A'.repeat(35)}`,
      /repeated/,
    ],
    [
      'bot token without an id',
      'ops_alert_bot_token',
      `:${b64u(randomBytes(26))}`,
      /not a Telegram bot token/,
    ],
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

  it('[T6-M-A2] the ops alert bot must be a DIFFERENT bot than the student bot', async () => {
    const same = `123456789:${b64u(randomBytes(26))}`;
    const error = await readMsgSecrets(
      msgSecretsWith({ telegram_bot_token: same, ops_alert_bot_token: same }),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WeakSecretError);
    expect((error as Error).message).toMatch(/different bot/);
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

/**
 * [T6-M-C3][P2 item 5][R2 1d] the unexplained `CONTROL` timeout of review MC2B-C2 turned out to include a second way to fail: CSPRNG material that spells a placeholder word (`fixme`, `dummy`), about
 * once in 400,000 keys. The reader keeps refusing such a value; every generator draws again. The first case is that rule with its control, the second reads many generated sets (slowest read named
 * in the failure text, bound asserted only under `PERF_GATE=1`).
 */
describe('[T6-M-C3][R2 1d] a generated secret is never one the boot refuses', () => {
  const spelling = (word: string): Buffer =>
    Buffer.from(`${'A'.repeat(20)}${word}${'Q'.repeat(18)}`, 'base64url');

  it('a random source that spells a placeholder word is asked again; CONTROL: the reader refuses that very value', async () => {
    const bad = spelling('dummy').toString('base64url');
    await expect(readMsgSecrets(msgSecretsWith({ unsubscribe_token_key: bad }))).rejects.toThrow(
      /placeholder/,
    );
    let calls = 0;
    const value = drawToken('unsubscribe_token_key', 32, (size) =>
      (calls += 1) === 1 ? spelling('dummy').subarray(0, size) : randomBytes(size),
    );
    expect(calls).toBe(2);
    expect(value).not.toBe(bad);
    expect(() =>
      drawToken('unsubscribe_token_key', 32, (size) => spelling('fixme').subarray(0, size)),
    ).toThrow(/placeholder-looking/);
  });

  it('500 reads accept every generated secret set; the slowest read is captured', async () => {
    const timings: number[] = [];
    const refused: string[] = [];
    const generated = Object.keys(GENERATED_MSG_KEYS) as (keyof typeof GENERATED_MSG_KEYS)[];
    for (let i = 0; i < 500; i += 1) {
      const set = Object.fromEntries(generated.map((name) => [name, drawToken(name, 32)]));
      const t0 = performance.now();
      try {
        await readMsgSecrets(msgSecretsWith(set));
      } catch (error) {
        refused.push(error instanceof WeakSecretError ? error.message : String(error));
      }
      timings.push(performance.now() - t0);
    }
    const slowest = Math.max(...timings);
    expect(refused, `a generated secret was refused (slowest read ${slowest.toFixed(1)} ms)`).toEqual([]);
    if (PERF_GATE) expect(slowest, 'the slowest of 500 reads (PERF_GATE=1)').toBeLessThan(250);
  });
});
