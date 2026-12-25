import { describe, expect, it, vi } from 'vitest';
import { loadProdCoreConfig } from '@prometheus/config';
import { isPlaceholderSecret, minimumSecretChars } from '@prometheus/infra-adapters/file-secrets';
import { SecretNotFoundError, type SecretsPort } from '@prometheus/infra-ports';
import { readPromptKey } from '../src/composition/feedback.js';
import { readMsgSecrets } from '../src/composition/msg-secrets.js';
import {
  drawToken,
  generateSecretSet,
  type RandomBytes,
  type SecretSetEntry,
} from '../src/composition/prod-secret-set.js';
import { coreSecretNames, LISTENER_TLS_SECRETS, OPS_API_SECRETS } from '../src/composition/prod-secrets.js';
import { Es256AccessTokens } from '../src/modules/identity/infra/jwt-es256.js';
import { Es256OpsSessionTokens } from '../src/modules/admin/infra/jwt-ops-session.js';
import { liveSelfHostedEnv, rehearsalSelfHostedEnv } from './support/prod-env.js';
import { randomBytes } from 'node:crypto';

/**
 * [P4/P5 ruling c2, c3, c4, c5] the secret set `selfhost:init` will write: one entry for every name `coreSecretNames(config)` and `OPS_API_SECRETS` return, in the format each REAL validator reads;
 * database passwords never `dev_...`; external secrets marked so init never overwrites them. The generated set is read through the production validators; a control with one wrong format fails.
 */
const live = loadProdCoreConfig(liveSelfHostedEnv({ SANDBOX_URL: 'https://sandbox:8443' }));
const rehearsal = loadProdCoreConfig(rehearsalSelfHostedEnv());

const portOf = (set: readonly SecretSetEntry[], over: Readonly<Record<string, string>> = {}): SecretsPort => {
  const values = new Map(set.flatMap((e) => (e.value === undefined ? [] : [[e.name, e.value] as const])));
  for (const [k, v] of Object.entries(over)) values.set(k, v);
  return {
    getSecret: (name) => {
      const value = values.get(name);
      return value === undefined ? Promise.reject(new SecretNotFoundError(name)) : Promise.resolve(value);
    },
  };
};

const names = (set: readonly SecretSetEntry[]): string[] => set.map((e) => e.name).sort();

describe('[P4/P5 c2] the set covers every name of both processes, once', () => {
  it.each([
    ['rehearsal', rehearsal],
    ['live, every capability on', live],
  ] as const)(
    '%s: exactly the union of coreSecretNames(config) and OPS_API_SECRETS, less the two listener leaves the stack PKI issues',
    (_label, config) => {
      const set = generateSecretSet(config);
      const issuedByPki: readonly string[] = LISTENER_TLS_SECRETS;
      expect(names(set)).toEqual(
        [...new Set([...coreSecretNames(config), ...OPS_API_SECRETS])]
          .filter((name) => !issuedByPki.includes(name))
          .sort(),
      );
    },
  );

  it('[P5b-4a] both processes read http_tls_cert_pem and http_tls_key_pem; neither name is a random secret', () => {
    for (const name of ['http_tls_cert_pem', 'http_tls_key_pem']) {
      expect(coreSecretNames(live)).toContain(name);
      expect(OPS_API_SECRETS).toContain(name);
      expect(names(generateSecretSet(live))).not.toContain(name);
    }
  });

  it('a name both processes read is ONE entry with ONE value, listing both services', () => {
    const set = generateSecretSet(live);
    for (const shared of [
      'compliance_digest_key',
      'msg_recipient_hmac_key',
      'identity_email_pepper',
      'valkey_password',
    ])
      expect(set.filter((e) => e.name === shared)).toHaveLength(1);
    expect(set.find((e) => e.name === 'valkey_password')?.services).toEqual(['core', 'ops-api']);
    expect(set.find((e) => e.name === 'jwt_es256_private_jwk')?.services).toEqual(['core']);
    expect(set.find((e) => e.name === 'ops_session_es256_private_jwk')?.services).toEqual(['ops-api']);
  });

  it('every name has a format: a name added to an allow-list without one fails here, not at init', () => {
    expect(() => generateSecretSet(live)).not.toThrow();
  });

  it('two runs give different values (nothing is derived or fixed)', () => {
    const a = generateSecretSet(rehearsal).find((e) => e.name === 'valkey_password')?.value;
    const b = generateSecretSet(rehearsal).find((e) => e.name === 'valkey_password')?.value;
    expect(a).not.toBe(b);
  });
});

describe('[P4/P5 c3] the generated set passes the real validators', () => {
  it.each([
    ['rehearsal', rehearsal, { telegram: false, opsAlerts: false }],
    ['live', live, { telegram: true, opsAlerts: true }],
  ] as const)(
    '%s: readMsgSecrets, readPromptKey and both ES256 loaders accept it',
    async (_l, config, bots) => {
      const set = generateSecretSet(config);
      // the bot tokens are the operator's (external, no starter): a live set is read with them supplied, in their real shape
      const bot = (): string =>
        `${String(Math.floor(Math.random() * 900_000_000) + 100_000_000)}:${randomBytes(26).toString('base64url')}`;
      const port = portOf(
        set,
        bots.telegram ? { telegram_bot_token: bot(), ops_alert_bot_token: bot() } : {},
      );
      const keys = await readMsgSecrets(port, bots);
      expect(keys.recipientSealKey).toHaveLength(32);
      expect(keys.recipientHmacKey.length).toBeGreaterThanOrEqual(32);
      await expect(readPromptKey(port)).resolves.toBeTypeOf('string');
      const now = (): number => Math.floor(Date.now() / 1000);
      await expect(
        Es256AccessTokens.fromPrivateJwk(await port.getSecret('jwt_es256_private_jwk'), now),
      ).resolves.toBeDefined();
      await expect(
        Es256OpsSessionTokens.fromPrivateJwk(await port.getSecret('ops_session_es256_private_jwk'), now),
      ).resolves.toBeDefined();
    },
  );

  it('the fixed formats of the ruling: seal key 32 bytes hex, webhook secret whsec_ + base64, JWKs ES256 P-256 private keys', () => {
    const value = (n: string): string => generateSecretSet(live).find((e) => e.name === n)?.value ?? '';
    expect(value('msg_recipient_seal_key_1')).toMatch(/^[0-9a-f]{64}$/);
    expect(value('resend_webhook_secret')).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
    for (const jwk of [
      'jwt_es256_private_jwk',
      'ops_session_es256_private_jwk',
      'sandbox_job_signing_private_jwk',
    ]) {
      expect(JSON.parse(value(jwk)) as unknown, jwk).toMatchObject({
        kty: 'EC',
        crv: 'P-256',
        kid: expect.any(String),
        d: expect.any(String),
      });
    }
  });

  it('CONTROL: one wrong format fails the real validator (a seal key in base64, a 16-byte seal key, an HS-shaped JWK)', async () => {
    const set = generateSecretSet(rehearsal);
    const bots = { telegram: false, opsAlerts: false };
    await expect(readMsgSecrets(portOf(set), bots)).resolves.toBeDefined();
    await expect(
      readMsgSecrets(portOf(set, { msg_recipient_seal_key_1: randomBytes(32).toString('base64') }), bots),
    ).rejects.toThrow(/msg_recipient_seal_key_1/);
    await expect(
      readMsgSecrets(portOf(set, { msg_recipient_seal_key_1: randomBytes(16).toString('hex') }), bots),
    ).rejects.toThrow(/msg_recipient_seal_key_1/);
    await expect(
      readMsgSecrets(portOf(set, { resend_webhook_secret: 'whsec_not base64!' }), bots),
    ).rejects.toThrow(/resend_webhook_secret/);
    await expect(
      Es256AccessTokens.fromPrivateJwk(JSON.stringify({ kty: 'oct', k: 'AAAA' }), () => 0),
    ).rejects.toThrow(/P-256 private JWK/);
  });
});

describe('[P4/P5 c4] database passwords and every generated value are never development placeholders', () => {
  it('no generated value is a placeholder, and the four database passwords are present and distinct', () => {
    const set = generateSecretSet(live);
    for (const e of set.filter((x) => x.origin === 'generated'))
      expect(isPlaceholderSecret(e.value ?? ''), e.name).toBe(false);
    const db = set.filter((e) => e.name.endsWith('_db_password'));
    expect(db.map((e) => e.name).sort()).toEqual([
      'app_core_db_password',
      'dbos_sys_db_password',
      'ops_api_server_db_password',
      'tel_ingest_login_db_password',
    ]);
    expect(new Set(db.map((e) => e.value)).size).toBe(4);
    for (const e of db) expect(e.value?.startsWith('dev_')).toBe(false);
  });

  it('a random source that yields a dev_ value is asked again; one that never stops is refused', () => {
    const devBytes = Buffer.from('dev_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'base64url');
    let first = true;
    const once: RandomBytes = (size) => {
      if (first) {
        first = false;
        return devBytes.subarray(0, size);
      }
      return randomBytes(size);
    };
    const set = generateSecretSet(rehearsal, once);
    expect(set.find((e) => e.name === 'app_core_db_password')?.value?.startsWith('dev_')).toBe(false);
    expect(() => generateSecretSet(rehearsal, (size) => devBytes.subarray(0, size))).toThrow(
      /placeholder-looking/,
    );
  });

  it('[ENG-T8 P17.0] a value that would begin with `-` is asked again (a program takes such an argument for an option); a source that yields no other is refused', () => {
    const dashBytes = Buffer.from(`-${'A'.repeat(42)}`, 'base64url');
    expect(dashBytes.toString('base64url')).toMatch(/^-/);
    let asked = 0;
    const value = drawToken('pg_admin_password', 24, (size) => {
      asked += 1;
      return asked === 1 ? dashBytes.subarray(0, size) : Buffer.from(`b${'A'.repeat(31)}`, 'base64url');
    });
    expect([asked, value]).toEqual([2, `b${'A'.repeat(31)}`]);
    expect(() => drawToken('pg_admin_password', 24, (size) => dashBytes.subarray(0, size))).toThrow(
      /leading '-'/,
    );
    // one base64url value in 64 begins with it: without the rule 2,000 draws hold about 31
    const drawn = Array.from({ length: 2_000 }, () => drawToken('pg_admin_password', 24));
    expect(drawn.filter((v) => v.startsWith('-'))).toEqual([]);
  });
});

describe('[P4/P5 c5] external secrets are marked, so init never overwrites them', () => {
  it('vendor-owned and operator-owned secrets are external with no value; resend_webhook_secret is external with a format-valid starter', () => {
    const set = generateSecretSet(live);
    const external = set.filter((e) => e.origin === 'external');
    expect(names(external)).toEqual(
      expect.arrayContaining([
        'resend_webhook_secret',
        'stripe_secret_key',
        'stripe_webhook_secret',
        'stripe_ops_read_key',
        'telegram_bot_token',
        'ops_alert_bot_token',
        'ops_alert_chat_id',
        'turnstile_secret_key',
        'elevenlabs_api_key',
        'openai_api_key',
      ]),
    );
    expect(external.filter((e) => e.value !== undefined).map((e) => e.name)).toEqual([
      'resend_webhook_secret',
    ]);
    // everything this stack owns is generated, with a value
    for (const e of set.filter((x) => x.origin === 'generated')) expect(e.value, e.name).toBeTypeOf('string');
  });

  it('a rehearsal set holds no vendor secret: the webhook starter and the optional Stripe read key (no value) are the only external names', () => {
    const external = generateSecretSet(rehearsal).filter((e) => e.origin === 'external');
    expect(external.map((e) => e.name).sort()).toEqual(['resend_webhook_secret', 'stripe_ops_read_key']);
    expect(external.filter((e) => e.value !== undefined).map((e) => e.name)).toEqual([
      'resend_webhook_secret',
    ]);
  });

  it('the set is returned, never printed', () => {
    const out = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      generateSecretSet(live);
      expect(out).not.toHaveBeenCalled();
      expect(err).not.toHaveBeenCalled();
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });
});

describe('[R1 M-3] the generator does not trust its random source, and a strong secret is at least 32 characters', () => {
  it('every generated secret that carries the strength rule meets it', () => {
    for (const e of generateSecretSet(live)) {
      const minimum = minimumSecretChars(e.name);
      if (minimum !== undefined && e.value !== undefined)
        expect(e.value.length, e.name).toBeGreaterThanOrEqual(minimum);
    }
    // the rule is not vacuous: it names the database, cache and key secrets of the stack
    expect(minimumSecretChars('app_core_db_password')).toBe(32);
    expect(minimumSecretChars('valkey_password')).toBe(32);
    expect(minimumSecretChars('identity_email_pepper')).toBe(32);
    expect(minimumSecretChars('stripe_secret_key')).toBeUndefined();
  });

  it('a source that returns fewer bytes than asked for is refused, naming the secret', () => {
    const short: RandomBytes = (size) => randomBytes(Math.max(1, size - 3));
    expect(() => generateSecretSet(rehearsal, short)).toThrow(/random source returned \d+ bytes/);
  });

  it('a source that returns a zero buffer (or any one repeated byte) is refused', () => {
    expect(() => generateSecretSet(rehearsal, (size) => Buffer.alloc(size))).toThrow(/identical bytes/);
    expect(() => generateSecretSet(rehearsal, (size) => Buffer.alloc(size, 7))).toThrow(/identical bytes/);
  });

  it('CONTROL: the real source passes', () => {
    expect(() => generateSecretSet(rehearsal, randomBytes)).not.toThrow();
  });
});
