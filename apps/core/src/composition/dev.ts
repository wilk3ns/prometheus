import { ConfigError, type AiConfig, type DevCoreConfig } from '@prometheus/config';
import {
  FileSecretsAdapter,
  S3BlobEraserAdapter,
  S3VaultBlobStore,
  LocalEdgeContext,
  StripeFake,
  TelegramFake,
  TurnstileTestFake,
  VoiceAgentFake,
  mailpitTransport,
  SigningMailFake,
  type MailEventTiming,
  type SignedMailEvent,
  mockOidcIdentityProvider,
} from '@prometheus/infra-adapters/local';
import { HttpSandboxClient } from '@prometheus/infra-adapters/sandbox';
import {
  ValkeyCacheAdapter,
  ValkeyCounter,
  ValkeyRateLimiter,
  ValkeyStream,
} from '@prometheus/infra-adapters/valkey';
import { openCoreRuntime, type CoreRuntime, type CoreRuntimeOptions } from '../bootstrap.js';
import type { BootChecks } from '../serve/boot-checks.js';
import { noBootChecks } from './dev-boot-checks.js';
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
  /** The student bot and the ops alert bot, as two recording fakes (T6 M-A2). */
  readonly telegramFake: TelegramFake;
  readonly opsAlertFake: TelegramFake;
}

/** Where the local provider fake delivers its signed events (TC-26 section 3). */
export interface MailEventWiring {
  /** In-process delivery (the IT harness calls its own app: no socket, nothing leaks to a dev core on the default port). Wins over any URL. */
  readonly post?: (event: SignedMailEvent) => unknown;
  /** The target when neither `MAIL_FAKE_WEBHOOK_URL` nor `post` is given (the server: its own listening port). */
  readonly defaultWebhookUrl?: string;
  /** Test mode: `eventDelayMs: 0` makes the event outrun the send's own bookkeeping (the H-1 race). Production-like defaults otherwise. */
  readonly timing?: MailEventTiming;
}

export async function buildDevAdapters(
  config: DevCoreConfig,
  events: MailEventWiring = {},
): Promise<DevAdapters> {
  const secrets = new FileSecretsAdapter(config.secretsDir);
  const mailpit = mailpitTransport(config.mailpit.host, config.mailpit.port);
  // MAIL_FAKE_EVENTS=auto (default): the local provider answers every accepted message with a signed delivery event (or a bounce for bounce+...)
  let mail: CoreAdapters['mail'] = mailpit;
  if (config.mailFake.events === 'auto') {
    const webhookUrl = config.mailFake.webhookUrl ?? events.defaultWebhookUrl;
    if (events.post === undefined && webhookUrl === undefined)
      throw new ConfigError([
        'MAIL_FAKE_WEBHOOK_URL: MAIL_FAKE_EVENTS=auto needs a webhook target (set it, or set MAIL_FAKE_EVENTS=off)',
      ]);
    const post = events.post;
    mail = new SigningMailFake(
      mailpit,
      { webhookUrl: webhookUrl ?? 'in-process', secret: await secrets.getSecret('resend_webhook_secret') },
      post === undefined ? undefined : (_url, event) => Promise.resolve(post(event)),
      events.timing,
    );
  }
  const rateLimit = new ValkeyRateLimiter(config.valkeyUrl);
  const counter = new ValkeyCounter(config.valkeyUrl);
  const voiceFake = new VoiceAgentFake(await secrets.getSecret('voice_webhook_hmac_secret'));
  const turnstile = new TurnstileTestFake();
  const telegramFake = new TelegramFake();
  const opsAlertFake = new TelegramFake();
  const stripeFake = new StripeFake(await secrets.getSecret('stripe_webhook_secret'));
  const blueprintCache = new ValkeyCacheAdapter(config.valkeyUrl);
  const nonceCache = new ValkeyCacheAdapter(config.valkeyUrl);
  const telemetryStream = new ValkeyStream(config.valkeyUrl);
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
  const exportsEraser = new S3BlobEraserAdapter({ ...s3, bucket: vault.exportsBucket });
  const vaultStore = new S3VaultBlobStore({
    ...s3,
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
  return {
    secrets,
    identityProviders: {
      GOOGLE: mockOidcIdentityProvider(config.mockOidcUrl, 'GOOGLE', config.oidcClientIds.GOOGLE),
      APPLE: mockOidcIdentityProvider(config.mockOidcUrl, 'APPLE', config.oidcClientIds.APPLE),
    },
    mail,
    telegram: telegramFake,
    telegramEnabled: true,
    opsAlertBot: opsAlertFake,
    telegramFake,
    opsAlertFake,
    bot: turnstile,
    voice: voiceFake,
    rateLimit,
    counter,
    voiceFake,
    turnstile,
    payments: stripeFake,
    stripeFake,
    edge: new LocalEdgeContext(config.clientIpHeader ?? 'cf-connecting-ip'),
    vaultBlobs: { quarantine, cleanVault, exports: exportsEraser },
    vaultStore,
    vaultStreams: vaultStore,
    ...(sandbox === undefined ? {} : { sandbox }),
    blueprintCache,
    nonceCache,
    telemetryStream,
    async close() {
      await blueprintCache.close();
      await nonceCache.close();
      await telemetryStream.close();
      await counter.close();
      quarantine.destroy();
      vaultStore.destroy();
      cleanVault.destroy();
      exportsEraser.destroy();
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
  config: DevCoreConfig,
  ai: AiConfig,
  prepare: (adapters: DevAdapters) => void = () => undefined,
  options: CoreRuntimeOptions & {
    readonly mailEvents?: MailEventWiring;
    readonly bootChecks?: BootChecks;
  } = {},
): Promise<DevRuntime> {
  const { mailEvents, bootChecks = noBootChecks, ...runtimeOptions } = options;
  const adapters = await buildDevAdapters(config, mailEvents);
  prepare(adapters);
  const runtime = await openCoreRuntime(config, ai, adapters, bootChecks, runtimeOptions);
  return { ...runtime, adapters };
}
