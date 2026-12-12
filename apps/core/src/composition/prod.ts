import type { ProdAdapterConfig } from '@prometheus/config';
import type { SecretsPort, VaultBlobs } from '@prometheus/infra-ports';
import type { MailTransportPort } from '@prometheus/infra-ports/mail';
import { appleIdentityProvider } from '@prometheus/infra-adapters/apple-oidc';
import { CloudflareEdgeContext, CloudflareTurnstile } from '@prometheus/infra-adapters/cloudflare';
import { ElevenLabsVoiceAgent } from '@prometheus/infra-adapters/elevenlabs';
import { googleIdentityProvider } from '@prometheus/infra-adapters/google-oidc';
import { ResendMailTransport } from '@prometheus/infra-adapters/mail';
import { StripePayments } from '@prometheus/infra-adapters/stripe';
import { TelegramBotApi } from '@prometheus/infra-adapters/telegram';
import {
  ValkeyCacheAdapter,
  ValkeyCounter,
  ValkeyRateLimiter,
  ValkeyStream,
} from '@prometheus/infra-adapters/valkey';
import type { CoreAdapters } from './adapters.js';
import { assertBotToken } from './msg-secrets.js';

/**
 * PRODUCTION composition (ENG-T3 §1 `prod.ts`): compile-time pinned Google / Apple issuers + JWKS, Cloudflare
 * Turnstile siteverify + edge headers, SMTP (TLS required) or Resend, ElevenLabs Agents Standard (NO_AUDIO /
 * QA_AUDIO_30D agents), Stripe (official SDK; secret key + webhook secret from SecretsPort) and TLS Valkey. Secrets come from the caller's SecretsPort (Azure Key Vault in T8). dependency-cruiser forbids
 * this file from reaching `packages/infra-adapters/local/**` (mock-oidc, Mailpit, fakes).
 */
export async function buildProdAdapters(
  config: ProdAdapterConfig,
  secrets: SecretsPort,
  /** The vault's Azure Blob containers (private endpoint, managed identity): injected by the T8 server entry. */
  vaultBlobs: VaultBlobs,
): Promise<CoreAdapters> {
  const mail: MailTransportPort & { close?: () => void } = new ResendMailTransport(
    await secrets.getSecret('resend_api_key'),
    config.mail.from,
  );
  const rateLimit = new ValkeyRateLimiter(config.valkeyUrl);
  const counter = new ValkeyCounter(config.valkeyUrl);
  const telemetryStream = new ValkeyStream(config.valkeyUrl);
  const nonceCache = new ValkeyCacheAdapter(config.valkeyUrl);
  return {
    secrets,
    identityProviders: {
      GOOGLE: googleIdentityProvider(config.oidcClientIds.GOOGLE),
      APPLE: appleIdentityProvider(config.oidcClientIds.APPLE),
    },
    mail,
    // a placeholder or malformed bot token fails the boot here (DECISIONS 2026-12-09), before any bot exists
    telegram: new TelegramBotApi({
      token: assertBotToken('telegram_bot_token', (await secrets.getSecret('telegram_bot_token')).trim()),
    }),
    opsAlertBot: new TelegramBotApi({
      token: assertBotToken('ops_alert_bot_token', (await secrets.getSecret('ops_alert_bot_token')).trim()),
    }),
    bot: new CloudflareTurnstile(await secrets.getSecret('turnstile_secret_key'), config.turnstileHostnames),
    voice: new ElevenLabsVoiceAgent({
      apiKey: await secrets.getSecret('elevenlabs_api_key'),
      baseUrl: config.elevenlabs.baseUrl,
      agentIds: config.elevenlabs.agentIds,
      webhookSecret: await secrets.getSecret('voice_webhook_hmac_secret'),
    }),
    rateLimit,
    counter,
    payments: new StripePayments({
      secretKey: await secrets.getSecret('stripe_secret_key'),
      webhookSecret: await secrets.getSecret('stripe_webhook_secret'),
    }),
    edge: new CloudflareEdgeContext(),
    vaultBlobs,
    telemetryStream,
    nonceCache,
    async close() {
      await telemetryStream.close();
      await nonceCache.close();
      mail.close?.();
      await rateLimit.close();
      await counter.close();
    },
  };
}
