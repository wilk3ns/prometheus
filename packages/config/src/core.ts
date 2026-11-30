import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { ConfigError } from './env.js';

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
  /** Public origin of the student app (magic links point at `${origin}/auth/magic#token=...`). */
  APP_PUBLIC_ORIGIN: z.url({ protocol: /^https?$/ }).default('http://localhost:5173'),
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
  VOICE_MAX_CONCURRENT: z.coerce.number().int().min(1).max(1000).default(25),
  VOICE_PLAN_CONCURRENCY: z.coerce.number().int().min(1).max(1000).default(25),
  /** CB-01 hook: `CHAT_REDIRECT_COLD` sends cold paid traffic to chat instead of voice. */
  VOICE_COLD_TRAFFIC_MODE: z.enum(['ALLOW', 'CHAT_REDIRECT_COLD']).default('ALLOW'),
  /** V1 sweeper: seconds after slot expiry before an unverified call is reconciled through the vendor. */
  VOICE_RECONCILE_GRACE_SECONDS: z.coerce.number().int().min(0).max(86_400).default(300),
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
  ACTIVE_SEASON: z
    .string()
    .regex(/^\d{4}-(FALL|SPRING)$/)
    .default('2027-FALL'),
});

export interface CoreConfig {
  readonly postgres: {
    readonly host: string;
    readonly port: number;
    readonly database: string;
    readonly sslmode: 'disable' | 'require' | 'verify-full';
  };
  readonly secretsDir: string;
  readonly httpPort: number;
  readonly embeddings: boolean;
  /** Dev/test endpoints (`/api/v1/dev/*`): local profile only (LOW-5). */
  readonly devEndpoints: boolean;
  readonly valkeyUrl: string;
  readonly appPublicOrigin: string;
  readonly clientIpHeader: string | undefined;
  readonly mockOidcUrl: string;
  readonly oidcClientIds: { readonly GOOGLE: readonly string[]; readonly APPLE: readonly string[] };
  readonly mailpit: { readonly host: string; readonly port: number };
  readonly voice: {
    readonly maxConcurrent: number;
    readonly planConcurrency: number;
    readonly coldTrafficMode: 'ALLOW' | 'CHAT_REDIRECT_COLD';
    readonly activeSeason: string;
    readonly reconcileGraceSeconds: number;
    readonly redriveAfterSeconds: number;
    readonly vendorRetry: {
      readonly baseDelayMs: number;
      readonly maxDelayMs: number;
      readonly totalBudgetMs: number;
    };
    readonly webhookAwaitMs: number;
  };
  readonly sweepIntervalMs: number;
}

function issues(error: z.ZodError, fallback: string): ConfigError {
  return new ConfigError(error.issues.map((i) => `${i.path.join('.') || fallback}: ${i.message}`));
}

export function loadCoreConfig(env: Readonly<Record<string, string | undefined>>): CoreConfig {
  const parsed = CoreEnv.safeParse(env);
  if (!parsed.success) throw issues(parsed.error, 'INFRA_PROFILE');
  const e = parsed.data;
  return {
    postgres: { host: e.PG_HOST, port: e.PG_PORT, database: e.PG_DATABASE, sslmode: e.PG_SSLMODE },
    secretsDir: e.SECRETS_DIR,
    httpPort: e.CORE_HTTP_PORT,
    embeddings: e.MATCHING_EMBEDDINGS === 'on',
    devEndpoints: e.INFRA_PROFILE === 'local',
    valkeyUrl: e.VALKEY_URL,
    appPublicOrigin: e.APP_PUBLIC_ORIGIN.replace(/\/$/, ''),
    clientIpHeader: e.CLIENT_IP_HEADER,
    mockOidcUrl: e.MOCK_OIDC_URL,
    oidcClientIds: { GOOGLE: e.GOOGLE_OIDC_CLIENT_IDS, APPLE: e.APPLE_OIDC_CLIENT_IDS },
    mailpit: { host: e.MAILPIT_SMTP_HOST, port: e.MAILPIT_SMTP_PORT },
    voice: {
      maxConcurrent: e.VOICE_MAX_CONCURRENT,
      planConcurrency: e.VOICE_PLAN_CONCURRENCY,
      coldTrafficMode: e.VOICE_COLD_TRAFFIC_MODE,
      activeSeason: e.ACTIVE_SEASON,
      reconcileGraceSeconds: e.VOICE_RECONCILE_GRACE_SECONDS,
      redriveAfterSeconds: e.VOICE_REDRIVE_AFTER_SECONDS,
      vendorRetry: {
        baseDelayMs: e.VOICE_VENDOR_RETRY_BASE_MS,
        maxDelayMs: e.VOICE_VENDOR_RETRY_MAX_MS,
        totalBudgetMs: e.VOICE_VENDOR_RETRY_TOTAL_MS,
      },
      webhookAwaitMs: e.VOICE_WEBHOOK_AWAIT_MS,
    },
    sweepIntervalMs: e.CORE_SWEEP_INTERVAL_MS,
  };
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
  MAIL_PROVIDER: z.enum(['SMTP', 'RESEND']),
  MAIL_FROM: z.string().min(3).max(256),
  SMTP_HOST: z.string().min(1).optional(),
  SMTP_PORT: Port.default(587),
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
  readonly mail:
    | { readonly provider: 'SMTP'; readonly from: string; readonly host: string; readonly port: number }
    | { readonly provider: 'RESEND'; readonly from: string };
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
  if (e.MAIL_PROVIDER === 'SMTP' && e.SMTP_HOST === undefined) {
    throw new ConfigError(['SMTP_HOST: required when MAIL_PROVIDER=SMTP']);
  }
  return {
    valkeyUrl: e.VALKEY_URL,
    oidcClientIds: { GOOGLE: e.GOOGLE_OIDC_CLIENT_IDS, APPLE: e.APPLE_OIDC_CLIENT_IDS },
    turnstileHostnames: e.TURNSTILE_HOSTNAMES,
    mail:
      e.MAIL_PROVIDER === 'SMTP' && e.SMTP_HOST !== undefined
        ? { provider: 'SMTP', from: e.MAIL_FROM, host: e.SMTP_HOST, port: e.SMTP_PORT }
        : { provider: 'RESEND', from: e.MAIL_FROM },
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
