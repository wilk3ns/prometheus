import { describe, expect, it } from 'vitest';
import { ConfigError, loadProdAdapterConfig } from '@prometheus/config';
import { SecretNotFoundError, type SecretsPort } from '@prometheus/infra-ports';
import { ElevenLabsVoiceAgent } from '@prometheus/infra-adapters/elevenlabs';
import { CloudflareEdgeContext, CloudflareTurnstile } from '@prometheus/infra-adapters/cloudflare';
import { StripePayments } from '@prometheus/infra-adapters/stripe';
import { OidcIdTokenVerifier } from '@prometheus/infra-adapters/oidc';
import { SmtpMailTransport } from '@prometheus/infra-adapters/mail';
import { buildProdAdapters } from '../src/composition/prod.js';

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
  MAIL_PROVIDER: 'SMTP',
  MAIL_FROM: 'Prometheus <no-reply@prometheusedu.eu>',
  SMTP_HOST: 'smtp.eu.example.com',
  ELEVENLABS_AGENT_ID_NO_AUDIO: 'agent_no_audio',
  ELEVENLABS_AGENT_ID_NO_AUDIO_RETRY: 'agent_no_audio_retry',
  ELEVENLABS_AGENT_ID_NO_AUDIO_BONUS: 'agent_no_audio_bonus',
  ELEVENLABS_AGENT_ID_QA_AUDIO_30D: 'agent_qa_30d',
  ELEVENLABS_AGENT_ID_QA_AUDIO_30D_RETRY: 'agent_qa_30d_retry',
  ELEVENLABS_AGENT_ID_QA_AUDIO_30D_BONUS: 'agent_qa_30d_bonus',
};

const secrets: SecretsPort = {
  getSecret: (name) =>
    [
      'smtp_username',
      'smtp_password',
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
    const vaultBlobs = { quarantine: eraser('quarantine'), cleanVault: eraser('clean-vault') };
    const adapters = await buildProdAdapters(loadProdAdapterConfig(env), secrets, vaultBlobs);
    expect(adapters.vaultBlobs).toBe(vaultBlobs);
    expect(adapters.identityProviders.GOOGLE).toBeInstanceOf(OidcIdTokenVerifier);
    expect(adapters.identityProviders.APPLE.provider).toBe('APPLE');
    expect(adapters.bot).toBeInstanceOf(CloudflareTurnstile);
    expect(adapters.mail).toBeInstanceOf(SmtpMailTransport);
    expect(adapters.voice).toBeInstanceOf(ElevenLabsVoiceAgent);
    expect(adapters.voice.ledgerFamily).toBe('elevenlabs');
    // [T4-G1] Stripe (official SDK, prod adapter only) and the Cloudflare edge headers
    expect(adapters.payments).toBeInstanceOf(StripePayments);
    expect(adapters.edge).toBeInstanceOf(CloudflareEdgeContext);
    await adapters.close();
  });

  it('refuses plaintext Valkey and an SMTP provider without a host', () => {
    expect(() => loadProdAdapterConfig({ ...env, VALKEY_URL: 'redis://cache:6379' })).toThrow(ConfigError);
    expect(() => loadProdAdapterConfig({ ...env, SMTP_HOST: undefined })).toThrow(ConfigError);
    expect(
      loadProdAdapterConfig({ ...env, MAIL_PROVIDER: 'RESEND', SMTP_HOST: undefined }).mail.provider,
    ).toBe('RESEND');
  });
});
