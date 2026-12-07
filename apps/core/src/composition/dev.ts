import { ConfigError, type AiConfig, type CoreConfig } from '@prometheus/config';
import {
  FileSecretsAdapter,
  S3BlobEraserAdapter,
  S3VaultBlobStore,
  LocalEdgeContext,
  StripeFake,
  ValkeyCacheAdapter,
  TurnstileTestFake,
  VoiceAgentFake,
  mailpitTransport,
  SigningMailFake,
  mockOidcIdentityProvider,
} from '@prometheus/infra-adapters/local';
import { HttpSandboxClient } from '@prometheus/infra-adapters/sandbox';
import { ValkeyRateLimiter } from '@prometheus/infra-adapters/valkey';
import { openCoreRuntime, type CoreRuntime, type CoreRuntimeOptions } from '../bootstrap.js';
import type { CoreAdapters } from './adapters.js';

/**
 * LOCAL / TEST composition (ENG-T3 §1 / ENG-T4 §1 `dev.ts`): `mock-oidc` issuers + JWKS, Mailpit SMTP, the
 * Turnstile test-secret fake, the in-process ElevenLabs fake (real webhook signature scheme), `stripe-fake`
 * (stateful PaymentIntents + real `Stripe-Signature` HMAC) and deterministic test edge headers. Never reachable from
 * `prod.ts` (dependency-cruiser `prod-composition-never-local`).
 */
export interface DevAdapters extends CoreAdapters {
  readonly voiceFake: VoiceAgentFake;
  readonly turnstile: TurnstileTestFake;
  readonly stripeFake: StripeFake;
}

export async function buildDevAdapters(config: CoreConfig): Promise<DevAdapters> {
  const secrets = new FileSecretsAdapter(config.secretsDir);
  const mailpit = mailpitTransport(config.mailpit.host, config.mailpit.port);
  // MAIL_FAKE_EVENTS=auto (default): the local provider answers every accepted message with a signed delivery event (or a bounce for bounce+...)
  const mail =
    process.env['MAIL_FAKE_EVENTS'] === 'off'
      ? mailpit
      : new SigningMailFake(mailpit, {
          webhookUrl: `http://127.0.0.1:${config.httpPort}/api/v1/webhooks/email/events`,
          secret: await secrets.getSecret('resend_webhook_secret'),
        });
  const rateLimit = new ValkeyRateLimiter(config.valkeyUrl);
  const voiceFake = new VoiceAgentFake(await secrets.getSecret('voice_webhook_hmac_secret'));
  const turnstile = new TurnstileTestFake();
  const stripeFake = new StripeFake(await secrets.getSecret('stripe_webhook_secret'));
  const blueprintCache = new ValkeyCacheAdapter(config.valkeyUrl);
  const vault = config.vaultBlobs;
  if (vault === undefined)
    throw new ConfigError(['S3_ENDPOINT / S3_ACCESS_KEY_ID: required by the local composition (MinIO)']);
  const s3 = {
    endpoint: vault.endpoint,
    region: vault.region,
    accessKeyId: vault.accessKeyId,
    secretAccessKey: await secrets.getSecret('s3_secret_access_key'),
  };
  const quarantine = new S3BlobEraserAdapter({ ...s3, bucket: vault.quarantineBucket });
  const cleanVault = new S3BlobEraserAdapter({ ...s3, bucket: vault.cleanVaultBucket });
  const vaultStore = new S3VaultBlobStore({
    ...s3,
    sandboxEndpoint: vault.sandboxEndpoint,
    quarantineBucket: vault.quarantineBucket,
    cleanVaultBucket: vault.cleanVaultBucket,
  });
  const sandbox =
    config.sandboxUrl === undefined
      ? undefined
      : new HttpSandboxClient({
          baseUrl: config.sandboxUrl,
          privateJwk: await secrets.getSecret('sandbox_job_signing_private_jwk'),
        });
  return {
    secrets,
    identityProviders: {
      GOOGLE: mockOidcIdentityProvider(config.mockOidcUrl, 'GOOGLE', config.oidcClientIds.GOOGLE),
      APPLE: mockOidcIdentityProvider(config.mockOidcUrl, 'APPLE', config.oidcClientIds.APPLE),
    },
    mail,
    bot: turnstile,
    voice: voiceFake,
    rateLimit,
    voiceFake,
    turnstile,
    payments: stripeFake,
    stripeFake,
    edge: new LocalEdgeContext(config.clientIpHeader ?? 'cf-connecting-ip'),
    vaultBlobs: { quarantine, cleanVault },
    vaultStore,
    ...(sandbox === undefined ? {} : { sandbox }),
    blueprintCache,
    async close() {
      await blueprintCache.close();
      quarantine.destroy();
      vaultStore.destroy();
      cleanVault.destroy();
      mailpit.close();
      await rateLimit.close();
    },
  };
}

export interface DevRuntime extends CoreRuntime {
  readonly adapters: DevAdapters;
}

/** `prepare` lets tests put the local fakes into a failure mode BEFORE the runtime boots (e.g. LOW-1). */
export async function openDevRuntime(
  config: CoreConfig,
  ai: AiConfig,
  prepare: (adapters: DevAdapters) => void = () => undefined,
  options: CoreRuntimeOptions = {},
): Promise<DevRuntime> {
  const adapters = await buildDevAdapters(config);
  prepare(adapters);
  const runtime = await openCoreRuntime(config, ai, adapters, options);
  return { ...runtime, adapters };
}
