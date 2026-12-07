import type { ProdAdapterConfig } from '@prometheus/config';
import type { MailTransportPort, SecretsPort, VaultBlobs } from '@prometheus/infra-ports';
import { appleIdentityProvider } from '@prometheus/infra-adapters/apple-oidc';
import { CloudflareEdgeContext, CloudflareTurnstile } from '@prometheus/infra-adapters/cloudflare';
import { ElevenLabsVoiceAgent } from '@prometheus/infra-adapters/elevenlabs';
import { googleIdentityProvider } from '@prometheus/infra-adapters/google-oidc';
import { ResendMailTransport, SmtpMailTransport } from '@prometheus/infra-adapters/mail';
import { StripePayments } from '@prometheus/infra-adapters/stripe';
import { ValkeyRateLimiter } from '@prometheus/infra-adapters/valkey';
import type { CoreAdapters } from './adapters.js';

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
  const mail: MailTransportPort & { close?: () => void } =
    config.mail.provider === 'SMTP'
      ? new SmtpMailTransport({
          host: config.mail.host,
          port: config.mail.port,
          from: config.mail.from,
          auth: {
            user: await secrets.getSecret('smtp_username'),
            pass: await secrets.getSecret('smtp_password'),
          },
          tls: 'REQUIRED',
        })
      : new ResendMailTransport(await secrets.getSecret('resend_api_key'), config.mail.from);
  const rateLimit = new ValkeyRateLimiter(config.valkeyUrl);
  return {
    secrets,
    identityProviders: {
      GOOGLE: googleIdentityProvider(config.oidcClientIds.GOOGLE),
      APPLE: appleIdentityProvider(config.oidcClientIds.APPLE),
    },
    mail,
    bot: new CloudflareTurnstile(await secrets.getSecret('turnstile_secret_key'), config.turnstileHostnames),
    voice: new ElevenLabsVoiceAgent({
      apiKey: await secrets.getSecret('elevenlabs_api_key'),
      baseUrl: config.elevenlabs.baseUrl,
      agentIds: config.elevenlabs.agentIds,
      webhookSecret: await secrets.getSecret('voice_webhook_hmac_secret'),
    }),
    rateLimit,
    payments: new StripePayments({
      secretKey: await secrets.getSecret('stripe_secret_key'),
      webhookSecret: await secrets.getSecret('stripe_webhook_secret'),
    }),
    edge: new CloudflareEdgeContext(),
    vaultBlobs,
    async close() {
      mail.close?.();
      await rateLimit.close();
    },
  };
}
