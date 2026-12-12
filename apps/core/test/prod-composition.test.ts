import { describe, expect, it } from 'vitest';
import { ConfigError, loadProdAdapterConfig } from '@prometheus/config';
import { SecretNotFoundError, type SecretsPort } from '@prometheus/infra-ports';
import { ElevenLabsVoiceAgent } from '@prometheus/infra-adapters/elevenlabs';
import { CloudflareEdgeContext, CloudflareTurnstile } from '@prometheus/infra-adapters/cloudflare';
import { StripePayments } from '@prometheus/infra-adapters/stripe';
import { OidcIdTokenVerifier } from '@prometheus/infra-adapters/oidc';
import { ResendMailTransport } from '@prometheus/infra-adapters/mail';
import { TelegramBotApi } from '@prometheus/infra-adapters/telegram';
import { ValkeyCacheAdapter, ValkeyStream } from '@prometheus/infra-adapters/valkey';
import { buildProdAdapters } from '../src/composition/prod.js';
import { readMsgSecrets } from '../src/composition/msg-secrets.js';
import { WeakSecretError } from '../src/composition/weak-secret.js';
import { msgSecretsWith } from './support/msg-secrets.js';

/**
 * [T3-G1] composition/prod.ts wires the PRODUCTION adapters only (pinned Google / Apple OIDC, Cloudflare
 * Turnstile, TLS SMTP, ElevenLabs, TLS Valkey); dependency-cruiser `prod-composition-never-local` proves it cannot
 * reach infra-adapters/local/** (mock-oidc, Mailpit, fakes). Construction is lazy: no network is touched here.
 */
const env = {
  VALKEY_URL: 'rediss://cache.internal:6380',
  GOOGLE_OIDC_CLIENT_IDS: 'web.apps.googleusercontent.com',
  APPLE_OIDC_CLIENT_IDS: 'app.prometheus.web',
  TURNSTILE_HOSTNAMES: 'prometheusedu.eu,pay.prometheusedu.eu',
  MAIL_PROVIDER: 'RESEND',
  MAIL_FROM: 'Prometheus <no-reply@prometheusedu.eu>',
  ELEVENLABS_AGENT_ID_NO_AUDIO: 'agent_no_audio',
  ELEVENLABS_AGENT_ID_NO_AUDIO_RETRY: 'agent_no_audio_retry',
  ELEVENLABS_AGENT_ID_NO_AUDIO_BONUS: 'agent_no_audio_bonus',
  ELEVENLABS_AGENT_ID_QA_AUDIO_30D: 'agent_qa_30d',
  ELEVENLABS_AGENT_ID_QA_AUDIO_30D_RETRY: 'agent_qa_30d_retry',
  ELEVENLABS_AGENT_ID_QA_AUDIO_30D_BONUS: 'agent_qa_30d_bonus',
};

const telegramSecrets = msgSecretsWith();
const secrets: SecretsPort = {
  getSecret: (name) =>
    name === 'telegram_bot_token' || name === 'ops_alert_bot_token'
      ? telegramSecrets.getSecret(name)
      : [
            'resend_api_key',
            'turnstile_secret_key',
            'elevenlabs_api_key',
            'voice_webhook_hmac_secret',
            'stripe_webhook_secret',
          ].includes(name)
        ? Promise.resolve(`test-${name}`)
        : name === 'stripe_secret_key'
          ? Promise.resolve('sk_test_never_used_offline')
          : Promise.reject(new SecretNotFoundError(name)),
};

describe('[T3-G1][T4-G1] production composition', () => {
  it('[CARRY-B3][Item4a] the six voice agent ids must be distinct (NO_AUDIO / QA_AUDIO_30D disjoint)', () => {
    expect(() =>
      loadProdAdapterConfig({ ...env, ELEVENLABS_AGENT_ID_QA_AUDIO_30D: 'agent_no_audio' }),
    ).toThrow(/disjoint/);
    expect(() =>
      loadProdAdapterConfig({ ...env, ELEVENLABS_AGENT_ID_NO_AUDIO_BONUS: 'agent_no_audio_retry' }),
    ).toThrow(/distinct/);
  });

  it('builds every production adapter from config + SecretsPort', async () => {
    const eraser = (bucket: string) => ({
      bucket,
      deleteObject: () => Promise.resolve('ABSENT' as const),
      listKeys: () => Promise.resolve([]),
    });
    const vaultBlobs = {
      quarantine: eraser('quarantine'),
      cleanVault: eraser('clean-vault'),
      exports: eraser('exports'),
    };
    const adapters = await buildProdAdapters(loadProdAdapterConfig(env), secrets, vaultBlobs);
    expect(adapters.vaultBlobs).toBe(vaultBlobs);
    // [T6-M-C1][architect M-B2 C1] the parent-session nonce cache and the telemetry stream are REQUIRED adapters of the production composition
    expect(adapters.nonceCache).toBeInstanceOf(ValkeyCacheAdapter);
    expect(adapters.telemetryStream).toBeInstanceOf(ValkeyStream);
    expect(adapters.identityProviders.GOOGLE).toBeInstanceOf(OidcIdTokenVerifier);
    expect(adapters.identityProviders.APPLE.provider).toBe('APPLE');
    expect(adapters.bot).toBeInstanceOf(CloudflareTurnstile);
    expect(adapters.mail).toBeInstanceOf(ResendMailTransport); // production mail is the Resend HTTP API only (TC-19 F-19)
    expect(adapters.voice).toBeInstanceOf(ElevenLabsVoiceAgent);
    expect(adapters.voice.ledgerFamily).toBe('elevenlabs');
    // [T4-G1] Stripe (official SDK, prod adapter only) and the Cloudflare edge headers
    expect(adapters.payments).toBeInstanceOf(StripePayments);
    expect(adapters.edge).toBeInstanceOf(CloudflareEdgeContext);
    // [T6-M-A2] the student bot and the separate ops alert bot are two production Bot API clients
    expect(adapters.telegram).toBeInstanceOf(TelegramBotApi);
    expect(adapters.opsAlertBot).toBeInstanceOf(TelegramBotApi);
    expect(adapters.opsAlertBot).not.toBe(adapters.telegram);
    await adapters.close();
  });

  /**
   * [T6-M-A2][DECISIONS 2026-12-09] real bot keys arrive later; until then a placeholder must never boot the production composition. CONTROL: the
   * test above builds with well-formed tokens.
   */
  it.each([
    ['telegram_bot_token', 'placeholder'],
    ['telegram_bot_token', 'test-telegram_bot_token'],
    ['telegram_bot_token', '123456789:changeme-changeme-changeme-change'],
    ['ops_alert_bot_token', ''],
    ['ops_alert_bot_token', '123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'],
  ])('[T6-M-A2] buildProdAdapters refuses %s = %j (fail closed at boot)', async (name, value) => {
    const eraser = (bucket: string) => ({
      bucket,
      deleteObject: () => Promise.resolve('ABSENT' as const),
      listKeys: () => Promise.resolve([]),
    });
    const withPlaceholder: SecretsPort = {
      getSecret: (secret) => (secret === name ? Promise.resolve(value) : secrets.getSecret(secret)),
    };
    await expect(
      buildProdAdapters(loadProdAdapterConfig(env), withPlaceholder, {
        quarantine: eraser('quarantine'),
        cleanVault: eraser('clean-vault'),
        exports: eraser('exports'),
      }),
    ).rejects.toBeInstanceOf(WeakSecretError);
  });

  it('refuses plaintext Valkey and any mail provider but Resend (SMTP is a local adapter)', () => {
    expect(() => loadProdAdapterConfig({ ...env, VALKEY_URL: 'redis://cache:6379' })).toThrow(ConfigError);
    expect(() => loadProdAdapterConfig({ ...env, MAIL_PROVIDER: 'SMTP' })).toThrow(ConfigError);
    expect(loadProdAdapterConfig(env).mail.provider).toBe('RESEND');
  });

  /**
   * [T6-M-A1][M-3] production reads the msg secrets through the very function `wireMsg` boots with (`readMsgSecrets`), from the secrets
   * port the PRODUCTION adapters carry. Control: strong secrets pass. The boot of the whole composition is proven in `t6-msg-routes.it.ts`.
   */
  it('[M-3] the production secrets port refuses a weak or empty msg secret and accepts a strong one', async () => {
    const eraser = (bucket: string) => ({
      bucket,
      deleteObject: () => Promise.resolve('ABSENT' as const),
      listKeys: () => Promise.resolve([]),
    });
    const prodSecrets = (over: Parameters<typeof msgSecretsWith>[0]): SecretsPort => {
      const msg = msgSecretsWith(over);
      return { getSecret: (name) => secrets.getSecret(name).catch(() => msg.getSecret(name)) };
    };
    const read = async (over: Parameters<typeof msgSecretsWith>[0]) => {
      const adapters = await buildProdAdapters(loadProdAdapterConfig(env), prodSecrets(over), {
        quarantine: eraser('quarantine'),
        cleanVault: eraser('clean-vault'),
        exports: eraser('exports'),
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
