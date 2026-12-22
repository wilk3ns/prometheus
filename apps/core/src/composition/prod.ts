import {
  assertGeoSourceForPayments,
  ConfigError,
  rehearsalOnlyAllowed,
  type ProdCoreConfig,
} from '@prometheus/config';
import type { SecretsPort } from '@prometheus/infra-ports';
import type { MailTransportPort } from '@prometheus/infra-ports/mail';
import { appleIdentityProvider } from '@prometheus/infra-adapters/apple-oidc';
import { CaddyEdgeContext } from '@prometheus/infra-adapters/caddy';
import { CloudflareTurnstile } from '@prometheus/infra-adapters/cloudflare';
import { ElevenLabsVoiceAgent } from '@prometheus/infra-adapters/elevenlabs';
import { googleIdentityProvider } from '@prometheus/infra-adapters/google-oidc';
import { ResendMailTransport } from '@prometheus/infra-adapters/mail';
import { HttpSandboxClient } from '@prometheus/infra-adapters/sandbox';
import { S3BlobEraserAdapter, S3VaultBlobStore } from '@prometheus/infra-adapters/s3-vault';
import { SmtpMailTransport } from '@prometheus/infra-adapters/smtp';
import { StripePayments } from '@prometheus/infra-adapters/stripe';
import { TelegramBotApi } from '@prometheus/infra-adapters/telegram';
import {
  RehearsalBotPolicy,
  UnavailableMailTransport,
  UnavailablePayments,
  UnavailableTelegram,
  UnavailableVoiceAgent,
  unavailableIdentityProvider,
} from '@prometheus/infra-adapters/unavailable';
import {
  ValkeyCacheAdapter,
  ValkeyCounter,
  ValkeyRateLimiter,
  ValkeyStream,
} from '@prometheus/infra-adapters/valkey';
import type { CoreAdapters } from './adapters.js';
import { assertBotToken } from './msg-secrets.js';

/** What a production entry needs beyond the ports: the Valkey handle its readiness check pings. */
export interface ProdAdapters extends CoreAdapters {
  readonly valkey: { ping(): Promise<void> };
}

/**
 * PRODUCTION composition (ADR-S-T8-02): `buildProdAdapters(config, secrets)` over `ProdCoreConfig.vendors`. One `switch` per capability toggle: a capability that is on gets its real adapter and reads
 * exactly its vendor's secrets (and nothing else reads them: the allow-list in `prod-secrets.ts` is built from the same toggles); one that is off gets the `unavailable` adapter, which only refuses
 * (it is not a fake, it answers nothing). Valkey, Postgres and the object store are always the TLS-verified real ones. dependency-cruiser forbids this file, and every production entry that
 * imports it, from reaching `packages/infra-adapters/local/**`, the test adapters or the compose mocks.
 *
 * `azure`: its secrets (Key Vault) and object store are the P16 adapters and do not exist yet; the composition refuses it here, by name, instead of falling back to anything.
 */
export async function buildProdAdapters(config: ProdCoreConfig, secrets: SecretsPort): Promise<ProdAdapters> {
  const vault = config.vaultBlobs;
  if (config.profile === 'azure' || vault === undefined)
    throw new ConfigError([
      `INFRA_PROFILE=${config.profile}: the Azure adapters (Key Vault secrets, Blob object store) arrive with T8 P16; only self-hosted composes today`,
    ]);
  const v = config.vendors;
  const ca = config.valkeyCaPath;
  // the loader refuses these first; the composition does not trust the object it is handed (a hand-built configuration must not reach a bypass adapter or a payment without a country source)
  if (v.turnstile === undefined && !rehearsalOnlyAllowed(config.deployment))
    throw new ConfigError(
      ['TURNSTILE: no bot protection is composed outside a rehearsal on a localhost edge'],
      ['TURNSTILE_DISABLED_FORBIDDEN'],
    );
  const stripeSecretKey = v.payments ? await secrets.getSecret('stripe_secret_key') : undefined;
  assertGeoSourceForPayments({ payments: v.payments, edgeMode: config.edgeMode }, stripeSecretKey ?? '');

  const mail = await buildMail(v.mail, secrets);
  const rateLimit = new ValkeyRateLimiter(config.valkeyUrl, undefined, ca);
  const counter = new ValkeyCounter(config.valkeyUrl, undefined, ca);
  const telemetryStream = new ValkeyStream(config.valkeyUrl, undefined, ca);
  const nonceCache = new ValkeyCacheAdapter(config.valkeyUrl, ca);
  const blueprintCache = new ValkeyCacheAdapter(config.valkeyUrl, ca);

  const s3 = {
    region: vault.region,
    accessKeyId: vault.accessKeyId,
    secretAccessKey: await secrets.getSecret('s3_secret_access_key'),
    ...(vault.caPath === undefined ? {} : { caPath: vault.caPath }),
  };
  const eraser = (bucket: string) =>
    new S3BlobEraserAdapter({ ...s3, endpoint: vault.internalEndpoint, bucket });
  const quarantine = eraser(vault.quarantineBucket);
  const cleanVault = eraser(vault.cleanVaultBucket);
  const exportsEraser = eraser(vault.exportsBucket);
  const vaultStore = new S3VaultBlobStore({
    ...s3,
    publicEndpoint: vault.endpoint,
    internalEndpoint: vault.internalEndpoint,
    sandboxEndpoint: vault.sandboxEndpoint,
    quarantineBucket: vault.quarantineBucket,
    cleanVaultBucket: vault.cleanVaultBucket,
    exportsBucket: vault.exportsBucket,
  });
  const sandbox =
    config.sandboxUrl === undefined
      ? undefined
      : new HttpSandboxClient({
          baseUrl: config.sandboxUrl,
          privateJwk: await secrets.getSecret('sandbox_job_signing_private_jwk'),
        });

  const student = v.telegram
    ? new TelegramBotApi({
        token: assertBotToken('telegram_bot_token', (await secrets.getSecret('telegram_bot_token')).trim()),
      })
    : new UnavailableTelegram();
  const opsAlertBot = v.opsAlerts
    ? new TelegramBotApi({
        token: assertBotToken('ops_alert_bot_token', (await secrets.getSecret('ops_alert_bot_token')).trim()),
      })
    : undefined;

  return {
    secrets,
    identityProviders: {
      GOOGLE: v.google.enabled
        ? googleIdentityProvider(v.google.clientIds)
        : unavailableIdentityProvider('GOOGLE'),
      APPLE: v.apple.enabled
        ? appleIdentityProvider(v.apple.clientIds)
        : unavailableIdentityProvider('APPLE'),
    },
    mail,
    telegram: student,
    telegramEnabled: v.telegram,
    ...(opsAlertBot === undefined ? {} : { opsAlertBot }),
    bot:
      v.turnstile === undefined
        ? new RehearsalBotPolicy()
        : new CloudflareTurnstile(await secrets.getSecret('turnstile_secret_key'), v.turnstile.hostnames),
    voice:
      v.voice === undefined
        ? new UnavailableVoiceAgent()
        : new ElevenLabsVoiceAgent({
            apiKey: await secrets.getSecret('elevenlabs_api_key'),
            baseUrl: v.voice.baseUrl,
            agentIds: v.voice.agentIds,
            webhookSecret: await secrets.getSecret('voice_webhook_hmac_secret'),
          }),
    rateLimit,
    counter,
    payments:
      stripeSecretKey !== undefined
        ? new StripePayments({
            secretKey: stripeSecretKey,
            webhookSecret: await secrets.getSecret('stripe_webhook_secret'),
          })
        : new UnavailablePayments(),
    edge: new CaddyEdgeContext(),
    vaultBlobs: { quarantine, cleanVault, exports: exportsEraser },
    vaultStore,
    vaultStreams: vaultStore,
    ...(sandbox === undefined ? {} : { sandbox, scanner: sandbox }),
    blueprintCache,
    nonceCache,
    telemetryStream,
    valkey: nonceCache,
    async close() {
      await blueprintCache.close();
      await nonceCache.close();
      await telemetryStream.close();
      await counter.close();
      quarantine.destroy();
      cleanVault.destroy();
      exportsEraser.destroy();
      vaultStore.destroy();
      (mail as MailTransportPort & { close?: () => void }).close?.();
      await rateLimit.close();
    },
  };
}

async function buildMail(
  capability: ProdCoreConfig['vendors']['mail'],
  secrets: SecretsPort,
): Promise<MailTransportPort> {
  switch (capability.provider) {
    case 'resend':
      return new ResendMailTransport(await secrets.getSecret('resend_api_key'), capability.from);
    case 'smtp':
      return new SmtpMailTransport({
        host: capability.host,
        port: capability.port,
        from: capability.from,
        auth:
          capability.user === undefined
            ? undefined
            : { user: capability.user, pass: await secrets.getSecret('smtp_password') },
        tls: 'REQUIRED',
        ...(capability.caPath === undefined ? {} : { caPath: capability.caPath }),
      });
    case 'none':
      return new UnavailableMailTransport();
  }
}
