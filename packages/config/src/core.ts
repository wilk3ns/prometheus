import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { ConfigError } from './env.js';
import { PublicBaseDomain, resolvePublicBaseDomain } from './public-base-domain.js';
import { OriginUrl, resolveOpsOrigin, resolvePublicOrigins } from './public-origins.js';

/**
 * apps/core configuration. The core connects to Postgres ONLY as `app_core` (password from SecretsPort).
 * Before T8 only the local composition (`INFRA_PROFILE=local`, composition/dev.ts) is runnable; the production
 * adapter wiring (composition/prod.ts) is validated by `loadProdAdapterConfig` and unit-tested.
 */
const Port = z.coerce.number().int().min(1).max(65535);
const CsvIds = z
  .string()
  .transform((v) =>
    v
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s !== ''),
  )
  .pipe(z.array(z.string().min(1).max(256)).min(1));

const CoreEnv = z.object({
  INFRA_PROFILE: z.literal('local', {
    message: 'apps/core is composable only with INFRA_PROFILE=local before T8',
  }),
  PG_HOST: z.string().min(1),
  PG_PORT: Port,
  PG_DATABASE: z.string().min(1),
  PG_SSLMODE: z.enum(['disable', 'require', 'verify-full']).default('disable'),
  SECRETS_DIR: z.string().refine((p) => isAbsolute(p), { message: 'must be an absolute path' }),
  CORE_HTTP_PORT: Port.default(8787),
  /** L2 query embeddings through RTE-matching.embed (off: pg_trgm only, zero model calls). */
  MATCHING_EMBEDDINGS: z.enum(['on', 'off']).default('off'),
  VALKEY_URL: z.url({ protocol: /^rediss?$/ }),
  /**
   * ENG-T5 vault object store of the LOCAL profile (MinIO): endpoint, region, access key id; the secret key is the
   * `s3_secret_access_key` secret. Both or neither: the Azure profile has no S3 and sets neither.
   */
  S3_ENDPOINT: z.url({ protocol: /^https?$/ }).optional(),
  S3_REGION: z.string().min(1).default('eu-central-1'),
  S3_ACCESS_KEY_ID: z.string().min(1).optional(),
  /**
   * How the doc-sandbox reaches the object store (`http://minio:9000` on the air-gapped `sbx_internal` network): presigned
   * URLs handed to the sandbox are signed for THIS endpoint, those handed to a browser for `S3_ENDPOINT`.
   */
  S3_SANDBOX_ENDPOINT: z.url({ protocol: /^https?$/ }).optional(),
  /** Where core reaches the doc-sandbox (the local `sbx-gateway` forwarder; prod transport is T8). Unset = no document pipeline. */
  SANDBOX_URL: z.url({ protocol: /^https?$/ }).optional(),
  /** How many sandbox jobs may run at once = the pool size behind the `doc-sandbox` queue (T8 raises it with the pool). */
  SANDBOX_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(1),
  /** `feature.essay_review` (GR-AI-034): off answers 503 on the essay-review routes. */
  FEATURE_ESSAY_REVIEW: z.enum(['on', 'off']).default('off'),
  VAULT_QUARANTINE_BUCKET: z.string().min(3).default('quarantine'),
  VAULT_CLEAN_BUCKET: z.string().min(3).default('clean-vault'),
  VAULT_EXPORTS_BUCKET: z.string().min(3).default('exports'),
  /** Public origin of the student app (magic links point at `${origin}/auth/magic#token=...`). Defaults to the dev server for the local profile only (`resolvePublicOrigins`). */
  APP_PUBLIC_ORIGIN: OriginUrl.optional(),
  /** Public origin of the marketing site (the apex): mailbox pages `/{locale}/unsubscribe/#u=` and `/{locale}/reminders/mute/#m=`, the one-click unsubscribe endpoint. Defaults to `https://<PUBLIC_BASE_DOMAIN>`. */
  PUBLIC_SITE_ORIGIN: OriginUrl.optional(),
  /** Username of the student bot (no `@`): the `/cmd@bot` suffix Telegram appends in groups and the `t.me` deep link are derived from it. */
  TELEGRAM_BOT_USERNAME: z
    .string()
    .regex(/^[A-Za-z][A-Za-z0-9_]{4,31}$/)
    .default('PrometheusEduBot'),
  /** Header carrying the client IP when behind a trusted proxy (Cloudflare: `cf-connecting-ip`); unset = socket. */
  CLIENT_IP_HEADER: z
    .string()
    .regex(/^[a-z0-9-]+$/)
    .optional(),
  MOCK_OIDC_URL: z.url({ protocol: /^http$/ }),
  GOOGLE_OIDC_CLIENT_IDS: CsvIds,
  APPLE_OIDC_CLIENT_IDS: CsvIds,
  MAILPIT_SMTP_HOST: z.string().min(1).default('localhost'),
  MAILPIT_SMTP_PORT: Port.default(1025),
  /**
   * LOCAL provider fake (TC-26 section 3; the schema is local-profile only before T8): `auto` answers every accepted message with a
   * signed delivery event, `off` does not. The event target is MAIL_FAKE_WEBHOOK_URL, or an in-process poster the composition injects
   * (the IT harness), or the server's own port; `auto` with none of them fails at boot.
   */
  MAIL_FAKE_EVENTS: z.enum(['auto', 'off']).default('auto'),
  MAIL_FAKE_WEBHOOK_URL: z.url({ protocol: /^https?$/ }).optional(),
  VOICE_MAX_CONCURRENT: z.coerce.number().int().min(1).max(1000).default(25),
  VOICE_PLAN_CONCURRENCY: z.coerce.number().int().min(1).max(1000).default(25),
  /** CB-01 hook: `CHAT_REDIRECT_COLD` sends cold paid traffic to chat instead of voice. */
  VOICE_COLD_TRAFFIC_MODE: z.enum(['ALLOW', 'CHAT_REDIRECT_COLD']).default('ALLOW'),
  /** V1 sweeper: seconds after slot expiry before an unverified call is reconciled through the vendor. */
  VOICE_RECONCILE_GRACE_SECONDS: z.coerce.number().int().min(0).max(86_400).default(300),
  /** T4 carry-in A1: consecutive sweeps a slot may be deferred before the P1 VOICE_SWEEP_SLOT_STUCK. */
  VOICE_SWEEP_ESCALATE_AFTER_DEFERRALS: z.coerce.number().int().min(1).max(10_000).default(10),
  /** HIGH-5: age of an unconfirmed NO_AUDIO deletion before the sweeper re-drives it (> the WF-11 retry budget). */
  VOICE_REDRIVE_AFTER_SECONDS: z.coerce
    .number()
    .int()
    .min(0)
    .default(25 * 3600),
  /** HIGH-5: WF-11 vendor-deletion backoff (base doubles; each wait <= max; total budget ~24 h). */
  VOICE_VENDOR_RETRY_BASE_MS: z.coerce.number().int().min(1).default(1_000),
  VOICE_VENDOR_RETRY_MAX_MS: z.coerce.number().int().min(1).max(3_600_000).default(3_600_000),
  VOICE_VENDOR_RETRY_TOTAL_MS: z.coerce
    .number()
    .int()
    .min(1)
    .default(24 * 3_600_000),
  /** How long the post-call webhook waits for WF-11 before acknowledging (the run continues durably). */
  VOICE_WEBHOOK_AWAIT_MS: z.coerce.number().int().min(0).max(30_000).default(5_000),
  /** Period of the reconciler / TTL-purge sweeper in the server process (0 = disabled). */
  CORE_SWEEP_INTERVAL_MS: z.coerce.number().int().min(0).default(60_000),
  /** The e-mail outbox dispatcher runs on its own short timer, never on the 60 s sweep (a receipt or a notice must not wait a minute). 0 disables. */
  CORE_OUTBOX_INTERVAL_MS: z.coerce.number().int().min(0).default(2_000),
  /** The telemetry drain (`telemetry:ingest` -> `tel.*`, as `telemetry_writer`): every 3 s by default. 0 disables. */
  CORE_TELEMETRY_DRAIN_INTERVAL_MS: z.coerce.number().int().min(0).default(3_000),
  ACTIVE_SEASON: z
    .string()
    .regex(/^\d{4}-(FALL|SPRING)$/)
    .default('2027-FALL'),
  // ---- ENG-T4 commerce ----
  /** Active price catalog: Beta (45 / 65 / 85 EUR, pre-VAT) or Option C (49 / 72 / 95 EUR, VAT inclusive). */
  PRICING_CATALOG: z.enum(['BETA_PRE_VAT', 'OPTION_C_VAT_INCLUSIVE']).default('BETA_PRE_VAT'),
  /** AZ VAT regime: before the STS registration (0 VAT, bank-withholding notice) or 18% inclusive. */
  AZ_VAT_REGIME: z.enum(['PRE_STS_BETA', 'POST_STS_INCLUSIVE']).default('PRE_STS_BETA'),
  /** The operator's campaign kill switch (ADR-S-T7-23b). Unset (and no deprecated alias): campaigns are on. */
  CAMPAIGNS_ENABLED: z.enum(['true', 'false']).optional(),
  /** DEPRECATED alias of `CAMPAIGNS_ENABLED` (its name before ADR-S-T7-23b). Either name set to `false` turns campaigns off (fail closed). Remove once every environment carries the new name. */
  FOUNDING_BETA_ENABLED: z.enum(['true', 'false']).optional(),
  /**
   * VAT registration numbers per jurisdiction, e.g. `{"AZ":"1234567890","KZ":"123456789012"}` (TIN strings only).
   * Absent KZ / GE / UZ: checkouts are refused with 422 VAT_REGISTRATION_PENDING (fail closed); AZ is mandatory
   * under AZ_VAT_REGIME=POST_STS_INCLUSIVE; UA charges 20% only when its TIN is set.
   */
  VAT_REGISTRATIONS_JSON: z.string().default('{}'),
  /** ENG-T5 section 2.1: the one public domain; `pay.`, `app.`, `ops.` and `hooks.` hang off it. */
  PUBLIC_BASE_DOMAIN: PublicBaseDomain.optional(),
  /** Origin of parent pay links; defaults to `https://pay.${PUBLIC_BASE_DOMAIN}`. */
  PAY_PUBLIC_ORIGIN: z.url({ protocol: /^https?$/ }).optional(),
  /** How long the Stripe webhook waits for the obligation driver before acknowledging (it continues durably). */
  STRIPE_WEBHOOK_AWAIT_MS: z.coerce.number().int().min(0).max(30_000).default(5_000),
  /** Consult item 5: driver contenders for L0 per process (priority semaphore around the driver's commerceTx). */
  COMMERCE_DRIVER_L0_PERMITS: z.coerce.number().int().min(1).max(2).default(1),
  /** COMMERCE_DRIVE: workers per replica (1 stays reserved for ORDER_PAID / DISPUTE) and the poll period. */
  COMMERCE_DRIVE_WORKERS: z.coerce.number().int().min(2).max(16).default(4),
  COMMERCE_DRIVE_TICK_MS: z.coerce.number().int().min(50).max(60_000).default(5_000),
  /** A manual payout claimed by an operator and left unsettled this long raises the P0 `CLAIM_STALE` (default 24 h). */
  COMMERCE_CLAIM_STALE_AFTER_HOURS: z.coerce.number().int().min(1).max(720).default(24),
  /**
   * CB-05 (WF-15): the UAH per EUR rate the UA retained-gross line is measured with (the spec states that line in UAH and the books are in EUR). No default, and REQUIRED outside
   * the local profile (the process refuses to boot without it: a legal-threshold breaker whose UA half can never fire must not run silently). Locally an absent rate leaves the UA
   * line `NOT_CONFIGURED` on the breaker board instead of guessing one.
   */
  BREAKER_UAH_PER_EUR: z.coerce.number().positive().max(1000).optional(),
  /** The origin the admin plane's WebAuthn assertions are audited against (the ops-api's `OPS_ORIGIN`; default `https://ops.<PUBLIC_BASE_DOMAIN>`). */
  OPS_ORIGIN: z.url({ protocol: /^https?$/ }).optional(),
  /** Direct (non-pooled) Postgres port of DBOS (LISTEN/NOTIFY + session SET need a session connection). */
  PG_DIRECT_PORT: Port.optional(),
});

/** Printed into HTML mail without escaping (copy `escape: 'none'`), so the charset is closed (consult-2 Q1). */
const Tin = z
  .string()
  .regex(/^[A-Z0-9][A-Z0-9-]{2,31}$/, { message: 'must match ^[A-Z0-9][A-Z0-9-]{2,31}$' });
const VatTinJson = z.strictObject({
  AZ: Tin.optional(),
  KZ: Tin.optional(),
  GE: Tin.optional(),
  UZ: Tin.optional(),
  UA: Tin.optional(),
});
export type VatJurisdiction = 'AZ' | 'KZ' | 'GE' | 'UZ' | 'UA';

export interface CommerceSettings {
  readonly catalog: 'BETA_PRE_VAT' | 'OPTION_C_VAT_INCLUSIVE';
  readonly azVatRegime: 'PRE_STS_BETA' | 'POST_STS_INCLUSIVE';
  readonly campaignsEnabled: boolean;
  /** VAT registration numbers (TIN strings only; the rates are code constants of the pricing domain). */
  readonly vatTin: Readonly<Partial<Record<VatJurisdiction, string>>>;
  readonly seasonCode: string;
  readonly payPublicOrigin: string;
  readonly webhookAwaitMs: number;
  readonly driverL0Permits: number;
  readonly driveWorkers: number;
  readonly driveTickMs: number;
  readonly claimStaleAfterHours: number;
  /** CB-05 UA line; `undefined` when not configured. */
  readonly uahPerEur: number | undefined;
}

export interface CoreConfig {
  readonly postgres: {
    readonly host: string;
    readonly port: number;
    readonly database: string;
    readonly sslmode: 'disable' | 'require' | 'verify-full';
    /** DBOS connects here as dbos_sys, never through a pooler. */
    readonly directPort: number;
  };
  readonly secretsDir: string;
  readonly httpPort: number;
  readonly embeddings: boolean;
  /** Dev/test endpoints (`/api/v1/dev/*`): local profile only (LOW-5). */
  readonly devEndpoints: boolean;
  readonly valkeyUrl: string;
  /** The S3-compatible vault store of the local profile; `undefined` when the profile has none (Azure). */
  readonly vaultBlobs:
    | {
        readonly endpoint: string;
        readonly region: string;
        readonly accessKeyId: string;
        readonly quarantineBucket: string;
        readonly cleanVaultBucket: string;
        readonly exportsBucket: string;
        /** The endpoint the doc-sandbox reaches the store at (defaults to `endpoint`). */
        readonly sandboxEndpoint: string;
      }
    | undefined;
  /** The doc-sandbox base URL, or `undefined` when the document pipeline is not composed. */
  readonly sandboxUrl: string | undefined;
  /** Size of the sandbox pool = concurrency of the `doc-sandbox` DBOS queue. */
  readonly sandboxConcurrency: number;
  readonly features: { readonly essayReview: boolean };
  readonly publicBaseDomain: string;
  readonly appPublicOrigin: string;
  /** The apex: where mailbox links (unsubscribe, reminder mute) and the one-click unsubscribe endpoint live. */
  readonly publicSiteOrigin: string;
  readonly telegramBotUsername: string;
  readonly clientIpHeader: string | undefined;
  readonly mockOidcUrl: string;
  readonly oidcClientIds: { readonly GOOGLE: readonly string[]; readonly APPLE: readonly string[] };
  readonly mailpit: { readonly host: string; readonly port: number };
  /** The local provider fake; `webhookUrl` is honoured only when `events` is `auto`. */
  readonly mailFake: { readonly events: 'auto' | 'off'; readonly webhookUrl: string | undefined };
  readonly voice: {
    readonly maxConcurrent: number;
    readonly planConcurrency: number;
    readonly coldTrafficMode: 'ALLOW' | 'CHAT_REDIRECT_COLD';
    readonly activeSeason: string;
    readonly reconcileGraceSeconds: number;
    readonly redriveAfterSeconds: number;
    readonly escalateAfterDeferrals: number;
    readonly vendorRetry: {
      readonly baseDelayMs: number;
      readonly maxDelayMs: number;
      readonly totalBudgetMs: number;
    };
    readonly webhookAwaitMs: number;
  };
  readonly sweepIntervalMs: number;
  readonly outboxIntervalMs: number;
  readonly telemetryDrainIntervalMs: number;
  readonly commerce: CommerceSettings;
  /** The relying party and the one origin the admin assertions are audited against (the same pair as the ops-api's). */
  readonly opsWebAuthn: { readonly rpId: string; readonly origin: string };
}

function issues(error: z.ZodError, fallback: string): ConfigError {
  return new ConfigError(error.issues.map((i) => `${i.path.join('.') || fallback}: ${i.message}`));
}

/** The CB-05 rule (reviewer M-2): outside the local profile the UAH per EUR rate must be set, or the process refuses to boot. Takes the profile as text so T8's wider profile enum needs no edit here. */
export function assertBreakerFxConfigured(profile: string, uahPerEur: number | undefined): void {
  if (profile !== 'local' && uahPerEur === undefined)
    throw new ConfigError([
      `BREAKER_UAH_PER_EUR: required when INFRA_PROFILE=${profile} (CB-05's UA line cannot be measured without it; only the local profile may run without)`,
    ]);
}

export function loadCoreConfig(env: Readonly<Record<string, string | undefined>>): CoreConfig {
  const parsed = CoreEnv.safeParse(env);
  if (!parsed.success) throw issues(parsed.error, 'INFRA_PROFILE');
  const e = parsed.data;
  const domain = resolvePublicBaseDomain(e.INFRA_PROFILE, e.PUBLIC_BASE_DOMAIN);
  if (!domain.ok) throw new ConfigError([domain.issue]);
  assertBreakerFxConfigured(e.INFRA_PROFILE, e.BREAKER_UAH_PER_EUR);
  const origins = resolvePublicOrigins(
    e.INFRA_PROFILE,
    { appPublicOrigin: e.APP_PUBLIC_ORIGIN, publicSiteOrigin: e.PUBLIC_SITE_ORIGIN },
    domain.domain,
  );
  if (!origins.ok) throw new ConfigError(origins.issues);
  const opsOrigin = resolveOpsOrigin(e.INFRA_PROFILE, e.OPS_ORIGIN, domain.domain);
  if (!opsOrigin.ok) throw new ConfigError([opsOrigin.issue]);
  if ((e.S3_ENDPOINT === undefined) !== (e.S3_ACCESS_KEY_ID === undefined))
    throw new ConfigError(['S3_ENDPOINT / S3_ACCESS_KEY_ID: set both (local MinIO) or neither']);
  return {
    postgres: {
      host: e.PG_HOST,
      port: e.PG_PORT,
      database: e.PG_DATABASE,
      sslmode: e.PG_SSLMODE,
      directPort: e.PG_DIRECT_PORT ?? e.PG_PORT,
    },
    secretsDir: e.SECRETS_DIR,
    httpPort: e.CORE_HTTP_PORT,
    embeddings: e.MATCHING_EMBEDDINGS === 'on',
    devEndpoints: e.INFRA_PROFILE === 'local',
    valkeyUrl: e.VALKEY_URL,
    vaultBlobs:
      e.S3_ENDPOINT === undefined || e.S3_ACCESS_KEY_ID === undefined
        ? undefined
        : {
            endpoint: e.S3_ENDPOINT,
            region: e.S3_REGION,
            accessKeyId: e.S3_ACCESS_KEY_ID,
            quarantineBucket: e.VAULT_QUARANTINE_BUCKET,
            cleanVaultBucket: e.VAULT_CLEAN_BUCKET,
            exportsBucket: e.VAULT_EXPORTS_BUCKET,
            sandboxEndpoint: e.S3_SANDBOX_ENDPOINT ?? e.S3_ENDPOINT,
          },
    sandboxUrl: e.SANDBOX_URL,
    sandboxConcurrency: e.SANDBOX_CONCURRENCY,
    features: { essayReview: e.FEATURE_ESSAY_REVIEW === 'on' },
    publicBaseDomain: domain.domain,
    appPublicOrigin: origins.origins.appPublicOrigin,
    publicSiteOrigin: origins.origins.publicSiteOrigin,
    telegramBotUsername: e.TELEGRAM_BOT_USERNAME,
    clientIpHeader: e.CLIENT_IP_HEADER,
    mockOidcUrl: e.MOCK_OIDC_URL,
    oidcClientIds: { GOOGLE: e.GOOGLE_OIDC_CLIENT_IDS, APPLE: e.APPLE_OIDC_CLIENT_IDS },
    mailpit: { host: e.MAILPIT_SMTP_HOST, port: e.MAILPIT_SMTP_PORT },
    mailFake: {
      events: e.MAIL_FAKE_EVENTS,
      webhookUrl: e.MAIL_FAKE_EVENTS === 'auto' ? e.MAIL_FAKE_WEBHOOK_URL : undefined,
    },
    voice: {
      maxConcurrent: e.VOICE_MAX_CONCURRENT,
      planConcurrency: e.VOICE_PLAN_CONCURRENCY,
      coldTrafficMode: e.VOICE_COLD_TRAFFIC_MODE,
      activeSeason: e.ACTIVE_SEASON,
      reconcileGraceSeconds: e.VOICE_RECONCILE_GRACE_SECONDS,
      redriveAfterSeconds: e.VOICE_REDRIVE_AFTER_SECONDS,
      escalateAfterDeferrals: e.VOICE_SWEEP_ESCALATE_AFTER_DEFERRALS,
      vendorRetry: {
        baseDelayMs: e.VOICE_VENDOR_RETRY_BASE_MS,
        maxDelayMs: e.VOICE_VENDOR_RETRY_MAX_MS,
        totalBudgetMs: e.VOICE_VENDOR_RETRY_TOTAL_MS,
      },
      webhookAwaitMs: e.VOICE_WEBHOOK_AWAIT_MS,
    },
    sweepIntervalMs: e.CORE_SWEEP_INTERVAL_MS,
    outboxIntervalMs: e.CORE_OUTBOX_INTERVAL_MS,
    telemetryDrainIntervalMs: e.CORE_TELEMETRY_DRAIN_INTERVAL_MS,
    opsWebAuthn: {
      rpId: `ops.${domain.domain}`,
      origin: opsOrigin.origin,
    },
    commerce: {
      catalog: e.PRICING_CATALOG,
      azVatRegime: e.AZ_VAT_REGIME,
      // fail closed: the switch is off when EITHER name says so (an operator following an old runbook must still be able to stop a discount)
      campaignsEnabled: e.CAMPAIGNS_ENABLED !== 'false' && e.FOUNDING_BETA_ENABLED !== 'false',
      vatTin: parseVatTin(e.VAT_REGISTRATIONS_JSON, e.AZ_VAT_REGIME),
      seasonCode: e.ACTIVE_SEASON,
      payPublicOrigin: (e.PAY_PUBLIC_ORIGIN ?? `https://pay.${domain.domain}`).replace(/\/$/, ''),
      webhookAwaitMs: e.STRIPE_WEBHOOK_AWAIT_MS,
      driverL0Permits: e.COMMERCE_DRIVER_L0_PERMITS,
      driveWorkers: e.COMMERCE_DRIVE_WORKERS,
      driveTickMs: e.COMMERCE_DRIVE_TICK_MS,
      claimStaleAfterHours: e.COMMERCE_CLAIM_STALE_AFTER_HOURS,
      uahPerEur: e.BREAKER_UAH_PER_EUR,
    },
  };
}

function parseVatTin(
  raw: string,
  regime: 'PRE_STS_BETA' | 'POST_STS_INCLUSIVE',
): Readonly<Partial<Record<VatJurisdiction, string>>> {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new ConfigError(['VAT_REGISTRATIONS_JSON: must be JSON']);
  }
  const parsed = VatTinJson.safeParse(json);
  if (!parsed.success) throw issues(parsed.error, 'VAT_REGISTRATIONS_JSON');
  // fail closed at boot, in every profile: an inclusive AZ receipt without its Tax ID is a defective tax document
  if (regime === 'POST_STS_INCLUSIVE' && parsed.data.AZ === undefined) {
    throw new ConfigError(['VAT_REGISTRATIONS_JSON: AZ TIN required when AZ_VAT_REGIME=POST_STS_INCLUSIVE']);
  }
  return Object.fromEntries(Object.entries(parsed.data).filter(([, v]) => v !== undefined));
}

/**
 * Production adapter configuration (composition/prod.ts). Secrets themselves (Turnstile secret, ElevenLabs key,
 * webhook secrets, mail credentials) are read through SecretsPort, never from the environment.
 */
const ProdAdapterEnv = z.object({
  VALKEY_URL: z.url({ protocol: /^rediss$/, message: 'production Valkey requires TLS (rediss://)' }),
  GOOGLE_OIDC_CLIENT_IDS: CsvIds,
  APPLE_OIDC_CLIENT_IDS: CsvIds,
  /** Hostnames Turnstile tokens must have been solved on (LOW-1). */
  TURNSTILE_HOSTNAMES: CsvIds,
  MAIL_PROVIDER: z.literal('RESEND'),
  MAIL_FROM: z.string().min(3).max(256),
  ELEVENLABS_BASE_URL: z.url({ protocol: /^https$/ }).default('https://api.elevenlabs.io'),
  // one fixed-duration vendor agent per profile x call variant (T3 cycle-3 ruling: FREE 480 s, RETRY 435 s, BONUS 465 s)
  ELEVENLABS_AGENT_ID_NO_AUDIO: z.string().min(1),
  ELEVENLABS_AGENT_ID_NO_AUDIO_RETRY: z.string().min(1),
  ELEVENLABS_AGENT_ID_NO_AUDIO_BONUS: z.string().min(1),
  ELEVENLABS_AGENT_ID_QA_AUDIO_30D: z.string().min(1),
  ELEVENLABS_AGENT_ID_QA_AUDIO_30D_RETRY: z.string().min(1),
  ELEVENLABS_AGENT_ID_QA_AUDIO_30D_BONUS: z.string().min(1),
});

export interface VoiceAgentVariantIds {
  readonly FREE: string;
  readonly RETRY: string;
  readonly BONUS: string;
}

export interface ProdAdapterConfig {
  readonly valkeyUrl: string;
  readonly oidcClientIds: { readonly GOOGLE: readonly string[]; readonly APPLE: readonly string[] };
  readonly turnstileHostnames: readonly string[];
  /** Production is the Resend HTTP API only (TC-19 F-19); Mailpit SMTP is a local adapter. */
  readonly mail: { readonly provider: 'RESEND'; readonly from: string };
  readonly elevenlabs: {
    readonly baseUrl: string;
    readonly agentIds: {
      readonly NO_AUDIO: VoiceAgentVariantIds;
      readonly QA_AUDIO_30D: VoiceAgentVariantIds;
    };
  };
}

export function loadProdAdapterConfig(env: Readonly<Record<string, string | undefined>>): ProdAdapterConfig {
  const parsed = ProdAdapterEnv.safeParse(env);
  if (!parsed.success) throw issues(parsed.error, 'MAIL_PROVIDER');
  const e = parsed.data;
  // T4 carry-in B3 / ENG-T4 §0.3 Item 4(a): the six fixed agents are distinct, so NO_AUDIO and QA_AUDIO_30D are disjoint
  const noAudio = [
    e.ELEVENLABS_AGENT_ID_NO_AUDIO,
    e.ELEVENLABS_AGENT_ID_NO_AUDIO_RETRY,
    e.ELEVENLABS_AGENT_ID_NO_AUDIO_BONUS,
  ];
  const qaAudio = [
    e.ELEVENLABS_AGENT_ID_QA_AUDIO_30D,
    e.ELEVENLABS_AGENT_ID_QA_AUDIO_30D_RETRY,
    e.ELEVENLABS_AGENT_ID_QA_AUDIO_30D_BONUS,
  ];
  const agentProblems: string[] = [];
  if (new Set([...noAudio, ...qaAudio]).size !== 6)
    agentProblems.push('ELEVENLABS_AGENT_ID_*: the 6 agent ids must be distinct');
  if (noAudio.some((id) => qaAudio.includes(id))) {
    agentProblems.push('ELEVENLABS_AGENT_ID_*: NO_AUDIO and QA_AUDIO_30D agent sets must be disjoint');
  }
  if (agentProblems.length > 0) throw new ConfigError(agentProblems);
  return {
    valkeyUrl: e.VALKEY_URL,
    oidcClientIds: { GOOGLE: e.GOOGLE_OIDC_CLIENT_IDS, APPLE: e.APPLE_OIDC_CLIENT_IDS },
    turnstileHostnames: e.TURNSTILE_HOSTNAMES,
    mail: { provider: 'RESEND', from: e.MAIL_FROM },
    elevenlabs: {
      baseUrl: e.ELEVENLABS_BASE_URL,
      agentIds: {
        NO_AUDIO: {
          FREE: e.ELEVENLABS_AGENT_ID_NO_AUDIO,
          RETRY: e.ELEVENLABS_AGENT_ID_NO_AUDIO_RETRY,
          BONUS: e.ELEVENLABS_AGENT_ID_NO_AUDIO_BONUS,
        },
        QA_AUDIO_30D: {
          FREE: e.ELEVENLABS_AGENT_ID_QA_AUDIO_30D,
          RETRY: e.ELEVENLABS_AGENT_ID_QA_AUDIO_30D_RETRY,
          BONUS: e.ELEVENLABS_AGENT_ID_QA_AUDIO_30D_BONUS,
        },
      },
    },
  };
}
