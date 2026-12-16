import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadProdCoreConfig } from '@prometheus/config';
import { SecretNotFoundError, type SecretsPort } from '@prometheus/infra-ports';
import { CaddyEdgeContext } from '@prometheus/infra-adapters/caddy';
import { CloudflareTurnstile } from '@prometheus/infra-adapters/cloudflare';
import { ElevenLabsVoiceAgent } from '@prometheus/infra-adapters/elevenlabs';
import { ResendMailTransport } from '@prometheus/infra-adapters/mail';
import { S3VaultBlobStore } from '@prometheus/infra-adapters/s3-vault';
import { StripePayments } from '@prometheus/infra-adapters/stripe';
import { TelegramBotApi } from '@prometheus/infra-adapters/telegram';
import {
  RehearsalBotPolicy,
  UnavailableMailTransport,
  UnavailablePayments,
  UnavailableTelegram,
  UnavailableVoiceAgent,
} from '@prometheus/infra-adapters/unavailable';
import { ValkeyCacheAdapter, ValkeyStream } from '@prometheus/infra-adapters/valkey';
import { OidcIdTokenVerifier } from '@prometheus/infra-adapters/oidc';
import { buildProdAdapters } from '../src/composition/prod.js';
import { coreSecretNames } from '../src/composition/prod-secrets.js';
import { readMsgSecrets } from '../src/composition/msg-secrets.js';
import { WeakSecretError } from '../src/composition/weak-secret.js';
import { liveSelfHostedEnv, rehearsalSelfHostedEnv } from './support/prod-env.js';
import { msgSecretsWith } from './support/msg-secrets.js';

/**
 * [T3-G1][ADR-S-T8-02] `buildProdAdapters(config, secrets)` over the capability toggles. A capability that is on gets its real adapter and reads exactly its vendor's secrets; one that is off gets the
 * `unavailable` adapter and reads none; the secrets a process may read are the allow-list `coreSecretNames(config)`, so nothing reads a name outside it. Construction is lazy: no network is touched.
 * dependency-cruiser `prod-composition-never-local` proves the file cannot reach infra-adapters/local/**.
 */
const msg = msgSecretsWith();
const VENDOR_VALUES: Readonly<Record<string, string>> = {
  resend_api_key: 're_test_not_a_real_key',
  turnstile_secret_key: '0x4AAAAAAAAtestsecret',
  elevenlabs_api_key: 'xi-test-not-a-real-key',
  voice_webhook_hmac_secret: 'wsec_test_not_a_real_secret',
  stripe_webhook_secret: 'whsec_test_not_a_real_secret',
  stripe_secret_key: 'sk_test_never_used_offline',
  s3_secret_access_key: 'minio-test-secret-not-real',
  // the live environment composes the sandbox client (DOCUMENT_CHECKING=enabled), which needs a usable private JWK; a throwaway key made for this process
  sandbox_job_signing_private_jwk: JSON.stringify(
    generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' }),
  ),
};

/** A port that answers the msg secrets and the vendor values, and records every name asked for. */
function recordingSecrets(
  over: Readonly<Record<string, string>> = {},
): SecretsPort & { readonly asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    getSecret: (name) => {
      asked.push(name);
      const value = over[name] ?? VENDOR_VALUES[name];
      return value !== undefined
        ? Promise.resolve(value)
        : msg.getSecret(name).catch(() => Promise.reject(new SecretNotFoundError(name)));
    },
  };
}

describe('[ADR-S-T8-02][T3-G1][T4-G1] production composition: every capability on', () => {
  it('builds the real adapters, and asks only for names of its allow-list', async () => {
    const config = loadProdCoreConfig(liveSelfHostedEnv());
    const secrets = recordingSecrets();
    const adapters = await buildProdAdapters(config, secrets);
    expect(adapters.nonceCache).toBeInstanceOf(ValkeyCacheAdapter);
    expect(adapters.telemetryStream).toBeInstanceOf(ValkeyStream);
    expect(adapters.identityProviders.GOOGLE).toBeInstanceOf(OidcIdTokenVerifier);
    expect(adapters.identityProviders.APPLE.provider).toBe('APPLE');
    expect(adapters.bot).toBeInstanceOf(CloudflareTurnstile);
    expect(adapters.mail).toBeInstanceOf(ResendMailTransport);
    expect(adapters.voice).toBeInstanceOf(ElevenLabsVoiceAgent);
    expect(adapters.payments).toBeInstanceOf(StripePayments);
    expect(adapters.edge).toBeInstanceOf(CaddyEdgeContext);
    expect(adapters.telegram).toBeInstanceOf(TelegramBotApi);
    expect(adapters.opsAlertBot).toBeInstanceOf(TelegramBotApi);
    expect(adapters.opsAlertBot).not.toBe(adapters.telegram);
    expect(adapters.vaultStore).toBeInstanceOf(S3VaultBlobStore);
    expect(adapters.vaultStreams).toBe(adapters.vaultStore);
    const allowed = new Set(coreSecretNames(config));
    expect(secrets.asked.filter((n) => !allowed.has(n))).toEqual([]);
    await adapters.close();
  });

  it.each([
    ['telegram_bot_token', 'placeholder'],
    ['telegram_bot_token', 'test-telegram_bot_token'],
    ['telegram_bot_token', '123456789:changeme-changeme-changeme-change'],
    ['ops_alert_bot_token', ''],
    ['ops_alert_bot_token', '123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'],
  ])('[T6-M-A2] refuses %s = %j (fail closed at boot)', async (name, value) => {
    await expect(
      buildProdAdapters(loadProdCoreConfig(liveSelfHostedEnv()), recordingSecrets({ [name]: value })),
    ).rejects.toBeInstanceOf(WeakSecretError);
  });

  it('[CARRY-B3][Item4a] the six voice agent ids must be distinct (NO_AUDIO / QA_AUDIO_30D disjoint)', () => {
    expect(() =>
      loadProdCoreConfig(liveSelfHostedEnv({ ELEVENLABS_AGENT_ID_QA_AUDIO_30D: 'agent_no_audio' })),
    ).toThrow(/disjoint/);
    expect(() =>
      loadProdCoreConfig(liveSelfHostedEnv({ ELEVENLABS_AGENT_ID_NO_AUDIO_BONUS: 'agent_no_audio_retry' })),
    ).toThrow(/distinct/);
  });

  it('[M-3] the production secrets port refuses a weak or empty msg secret and accepts a strong one', async () => {
    const config = loadProdCoreConfig(liveSelfHostedEnv());
    const read = async (over: Parameters<typeof msgSecretsWith>[0]) => {
      const strongOver = msgSecretsWith(over);
      const adapters = await buildProdAdapters(config, {
        getSecret: (name) => strongOver.getSecret(name).catch(() => recordingSecrets().getSecret(name)),
      });
      try {
        return await readMsgSecrets(adapters.secrets);
      } finally {
        await adapters.close();
      }
    };
    expect((await read({})).unsubscribeKey.length).toBe(32);
    await expect(read({ unsubscribe_token_key: '' })).rejects.toBeInstanceOf(WeakSecretError);
    await expect(read({ unsubscribe_token_key: Buffer.alloc(32, 7).toString('base64url') })).rejects.toThrow(
      /repeated/,
    );
    await expect(read({ resend_webhook_secret: 'whsec_AAAA' })).rejects.toThrow(/at least 24 bytes/);
    await expect(read({ msg_recipient_seal_key_1: 'changeme' })).rejects.toBeInstanceOf(WeakSecretError);
  });
});

describe('[ADR-S-T8-02][A1 H-1] production composition: every capability off (a rehearsal)', () => {
  it('builds only refusing adapters, reads no vendor secret, and the allow-list names none of them', async () => {
    const config = loadProdCoreConfig(rehearsalSelfHostedEnv());
    const secrets = recordingSecrets();
    const adapters = await buildProdAdapters(config, secrets);
    expect(adapters.bot).toBeInstanceOf(RehearsalBotPolicy);
    expect(adapters.mail).toBeInstanceOf(UnavailableMailTransport);
    expect(adapters.voice).toBeInstanceOf(UnavailableVoiceAgent);
    expect(adapters.payments).toBeInstanceOf(UnavailablePayments);
    expect(adapters.telegram).toBeInstanceOf(UnavailableTelegram);
    expect(adapters.opsAlertBot).toBeUndefined();
    await expect(adapters.identityProviders.GOOGLE.verifyIdToken('x')).rejects.toThrow(
      /IDENTITY_PROVIDER_UNAVAILABLE/,
    );
    const vendor = [
      'resend_api_key',
      'turnstile_secret_key',
      'elevenlabs_api_key',
      'voice_webhook_hmac_secret',
      'stripe_secret_key',
      'stripe_webhook_secret',
      'telegram_bot_token',
      'ops_alert_bot_token',
      'ops_alert_chat_id',
      'openai_api_key',
      'gemini_api_key',
    ];
    expect(secrets.asked.filter((n) => vendor.includes(n))).toEqual([]);
    expect(coreSecretNames(config).filter((n) => vendor.includes(n))).toEqual([]);
    await adapters.close();
  });

  it('[CONTROL] the same allow-list function names every vendor secret once the capabilities are on', () => {
    const names = coreSecretNames(loadProdCoreConfig(liveSelfHostedEnv()));
    for (const n of [
      'resend_api_key',
      'turnstile_secret_key',
      'elevenlabs_api_key',
      'stripe_secret_key',
      'telegram_bot_token',
      'openai_api_key',
    ])
      expect(names).toContain(n);
  });

  it('[P4/P5 s1] each bot token follows its OWN toggle: readMsgSecrets over every combination, and the control refuses a missing one', async () => {
    const without = msgSecretsWith();
    const asked: string[] = [];
    const port = (missingBots: readonly string[]): SecretsPort => ({
      getSecret: (n) => {
        asked.push(n);
        return missingBots.includes(n) ? Promise.reject(new SecretNotFoundError(n)) : without.getSecret(n);
      },
    });
    const both = ['telegram_bot_token', 'ops_alert_bot_token'];
    const off = await readMsgSecrets(port(both), { telegram: false, opsAlerts: false });
    expect([off.telegramBotToken, off.opsAlertBotToken]).toEqual([undefined, undefined]);
    expect(asked.filter((n) => both.includes(n))).toEqual([]);
    // the student bot off, the ops alert bot on: only the ops alert token is read
    asked.length = 0;
    const opsOnly = await readMsgSecrets(port(['telegram_bot_token']), { telegram: false, opsAlerts: true });
    expect(opsOnly.telegramBotToken).toBeUndefined();
    expect(opsOnly.opsAlertBotToken).toMatch(/^\d+:/);
    expect(asked).not.toContain('telegram_bot_token');
    // the student bot on, the ops alert bot off: only the student token is read
    asked.length = 0;
    const studentOnly = await readMsgSecrets(port(['ops_alert_bot_token']), {
      telegram: true,
      opsAlerts: false,
    });
    expect(studentOnly.opsAlertBotToken).toBeUndefined();
    expect(asked).not.toContain('ops_alert_bot_token');
    // controls: a toggle that is on still refuses its missing token
    await expect(
      readMsgSecrets(port(['ops_alert_bot_token']), { telegram: false, opsAlerts: true }),
    ).rejects.toBeInstanceOf(SecretNotFoundError);
    await expect(
      readMsgSecrets(port(['telegram_bot_token']), { telegram: true, opsAlerts: false }),
    ).rejects.toBeInstanceOf(SecretNotFoundError);
    await expect(readMsgSecrets(port(both))).rejects.toBeInstanceOf(SecretNotFoundError);
  });

  it('[P4/P5 s1] the "two different bots" check applies only when both are on', async () => {
    const same = '123456789:Zq8Lm3Xv9Tn2Kb7Rw5Yd1Hc4Gj6Fs0PaB';
    const shared = msgSecretsWith({ telegram_bot_token: same, ops_alert_bot_token: same });
    await expect(readMsgSecrets(shared, { telegram: true, opsAlerts: true })).rejects.toThrow(
      /must be a different bot/,
    );
    expect((await readMsgSecrets(shared, { telegram: false, opsAlerts: true })).opsAlertBotToken).toBe(same);
    expect((await readMsgSecrets(shared, { telegram: true, opsAlerts: false })).telegramBotToken).toBe(same);
  });
});

describe('[P4/P5 s1] production composition: OPS_ALERTS is independent of TELEGRAM', () => {
  const OPS = ['ops_alert_bot_token', 'ops_alert_chat_id'];

  it('live with the student bot off and alerts on: the ops alert bot exists, the student bot is unavailable, and the allow-list follows each toggle', async () => {
    const config = loadProdCoreConfig(liveSelfHostedEnv({ TELEGRAM: 'disabled' }));
    const secrets = recordingSecrets();
    const adapters = await buildProdAdapters(config, secrets);
    expect(adapters.telegram).toBeInstanceOf(UnavailableTelegram);
    expect(adapters.telegramEnabled).toBe(false);
    expect(adapters.opsAlertBot).toBeInstanceOf(TelegramBotApi);
    expect(secrets.asked).toContain('ops_alert_bot_token');
    expect(secrets.asked).not.toContain('telegram_bot_token');
    const names = coreSecretNames(config);
    expect(names).toEqual(expect.arrayContaining(OPS));
    expect(names).not.toContain('telegram_bot_token');
    await adapters.close();
  });

  it('student bot on and alerts off (rehearsal): the student bot exists, no ops secret is named or read', async () => {
    const config = loadProdCoreConfig(
      rehearsalSelfHostedEnv({
        TELEGRAM: 'enabled',
        TELEGRAM_BOT_USERNAME: 'ExampleAdmissionsBot',
        OPS_ALERTS: 'disabled',
      }),
    );
    const secrets = recordingSecrets();
    const adapters = await buildProdAdapters(config, secrets);
    expect(adapters.telegram).toBeInstanceOf(TelegramBotApi);
    expect(adapters.telegramEnabled).toBe(true);
    expect(adapters.opsAlertBot).toBeUndefined();
    expect(secrets.asked.filter((n) => OPS.includes(n))).toEqual([]);
    expect(coreSecretNames(config).filter((n) => OPS.includes(n))).toEqual([]);
    expect(coreSecretNames(config)).toContain('telegram_bot_token');
    await adapters.close();
  });

  it('live with alerts off is refused at config load (control: the same environment with alerts on loads)', () => {
    expect(() => loadProdCoreConfig(liveSelfHostedEnv({ OPS_ALERTS: 'disabled' }))).toThrow(
      /OPS_ALERTS_DISABLED_FORBIDDEN/,
    );
    expect(() => loadProdCoreConfig(liveSelfHostedEnv({ OPS_ALERTS: 'telegram' }))).not.toThrow();
  });
});

describe('[P5b-2 geo][GEO-AZURE s1] GEO_SOURCE_REQUIRED_FOR_PAYMENTS: edge mode x payments x Stripe key prefix', () => {
  const FAKE_LIVE = 'sk_live_not_a_real_key_for_tests';
  const compose = (env: Record<string, string | undefined>, key: string) =>
    buildProdAdapters(loadProdCoreConfig(env), recordingSecrets({ stripe_secret_key: key }));
  const codeOf = async (open: () => Promise<{ close(): Promise<void> }>): Promise<string[] | undefined> => {
    try {
      await (await open()).close();
      return undefined;
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      return [...error.codes];
    }
  };
  const live = (edge: 'acme' | 'cloudflare') => liveSelfHostedEnv({ EDGE_MODE: edge });
  const rehearsal = (over: Record<string, string | undefined>) =>
    rehearsalSelfHostedEnv({ PAYMENTS: 'stripe', ...over });

  it.each([
    ['acme', 'sk_live_not_a_real_key_for_tests'],
    ['acme', 'rk_live_not_a_real_key_for_tests'],
    ['acme', 'xx_unknown_prefix_counts_as_live'],
    ['acme', ''],
  ] as const)('%s edge, payments on, key %s: refused', async (edge, key) => {
    expect(await codeOf(() => compose(live(edge), key))).toEqual(['GEO_SOURCE_REQUIRED_FOR_PAYMENTS']);
  });

  it('the message names the rule and never the key', async () => {
    const error = await compose(live('acme'), FAKE_LIVE).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(String(error)).toContain('EDGE_MODE=cloudflare');
    expect(String(error)).not.toContain(FAKE_LIVE);
  });

  it.each([
    ['a live key on a Cloudflare-fronted edge', () => live('cloudflare'), FAKE_LIVE],
    ['a test key on acme', () => live('acme'), 'sk_test_never_used_offline'],
    ['a test key in a localhost rehearsal', () => rehearsal({}), 'sk_test_never_used_offline'],
    ['payments off on acme (control)', () => liveSelfHostedEnv({ PAYMENTS: 'disabled' }), FAKE_LIVE],
  ] as const)('%s: boots', async (_label, env, key) => {
    expect(await codeOf(() => compose(env(), key))).toBeUndefined();
  });

  it('a live key in a localhost rehearsal is refused too (nothing supplies a country there)', async () => {
    expect(await codeOf(() => compose(rehearsal({}), FAKE_LIVE))).toEqual([
      'GEO_SOURCE_REQUIRED_FOR_PAYMENTS',
    ]);
  });
});

describe('[P5b-2 M-6] the composition does not trust the configuration object it is handed', () => {
  it('a hand-built live configuration without Turnstile does not get the bot bypass: TURNSTILE_DISABLED_FORBIDDEN', async () => {
    const config = loadProdCoreConfig(liveSelfHostedEnv());
    const handBuilt = { ...config, vendors: { ...config.vendors, turnstile: undefined } };
    const error = await buildProdAdapters(handBuilt, recordingSecrets()).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).codes).toEqual(['TURNSTILE_DISABLED_FORBIDDEN']);
  });

  it('CONTROL: the same hand-built shape in a localhost rehearsal composes the rehearsal policy', async () => {
    const config = loadProdCoreConfig(rehearsalSelfHostedEnv());
    const adapters = await buildProdAdapters(config, recordingSecrets());
    expect(adapters.bot).toBeInstanceOf(RehearsalBotPolicy);
    await adapters.close();
  });
});

describe('[ADR-S-T8-02] azure', () => {
  it('is refused by name until the P16 adapters exist (no fallback)', async () => {
    const azure = loadProdCoreConfig({
      ...liveSelfHostedEnv(),
      INFRA_PROFILE: 'azure',
      SECRETS_DIR: undefined,
      AZURE_KEY_VAULT_URL: 'https://kv.vault.azure.net',
      S3_ENDPOINT: undefined,
      S3_INTERNAL_ENDPOINT: undefined,
      S3_SANDBOX_ENDPOINT: undefined,
      S3_CA_PATH: undefined,
      S3_ACCESS_KEY_ID: undefined,
    });
    await expect(buildProdAdapters(azure, recordingSecrets())).rejects.toBeInstanceOf(ConfigError);
  });
});
