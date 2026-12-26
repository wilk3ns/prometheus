import { isIP } from 'node:net';
import { z } from 'zod';
import { checkValkeyTls, ValkeyCaEnvShape } from './cache.js';
import { resolveSecretsLocation, type SecretsLocation } from './secrets-location.js';
import { checkClientIpHeader, EdgeModeEnv, resolveImprint, type EdgeMode, type Imprint } from './edge.js';
import { AbsolutePath, HttpUrl, Port } from './env-types.js';
import { ConfigError, Refusals } from './errors.js';
import { loadDeploymentAiConfig, type AiConfig } from './ai.js';
import { PgEnvShape, resolvePgTls, type PgTls } from './pg.js';
import { isDevTestProfile, type InfraProfile, type ProductionProfile } from './profile.js';
import { PublicBaseDomain, resolvePublicBaseDomain } from './public-base-domain.js';
import { OriginUrl, resolveOpsOrigin, resolvePublicOrigins } from './public-origins.js';
import { loadDeployment, type DeploymentFacts } from './rehearsal.js';
import {
  BLANK_AS_UNSET_KEYS,
  requireExplicitSettings,
  resolveDocumentChecking,
  withoutBlank,
  type DocumentChecking,
} from './explicit-settings.js';
import { removedKeyRefusals } from './removed-keys.js';
import {
  AzureBlobAccountUrl,
  ErasuresExportEnvShape,
  resolveAzureBlobAccount,
  resolveErasuresExport,
  resolveS3Endpoints,
  S3EndpointEnvShape,
  type ErasuresExportConfig,
  type S3VaultConfig,
  type VaultConfig,
} from './storage.js';
import { loadVendorCapabilities, type VendorCapabilities } from './vendors.js';

/**
 * apps/core configuration (ADR-S-T8-01). The core connects to Postgres ONLY as `app_core` (password from SecretsPort).
 *
 * Two loaders over one shared shape, because the two compositions need different things:
 *   - `loadCoreConfig`     -> `CoreConfig`     dev-test only (`local` is its legacy name): the dev composition and its fakes (mock OIDC, Mailpit, the signing mail fake);
 *   - `loadProdCoreConfig` -> `ProdCoreConfig` `self-hosted` | `azure`: the capability toggles of the production composition and every startup refusal of ADR-S-T8-01.
 * Both extend the same `CoreConfig`-shaped common part, so every composition module that only needs the common part takes it unchanged.
 */

/**
 * R1 early read M-8: a webhook handler may wait for the durable run that long before it acknowledges. A process drains inside 20 s (`DRAIN_DEADLINE_MS`) with the settlement driver told to stop
 * at 14 s, so a production profile refuses an await that could outlast the drain and be cut at the hard exit (Stripe then retries, which the event-id dedupe absorbs, but the cut is avoidable).
 * `apps/core/test/settlement-drain-nesting.test.ts` keeps this value below the drain budget it depends on.
 */
export const PRODUCTION_WEBHOOK_AWAIT_MAX_MS = 10_000;

/** The variables both loaders read. The profile, the secrets location and the dev fakes are not in it. */
/** Shared with `dev-core.ts` (the dev-test loader, which no production image contains); not re-exported by the package index. */
export const CommonShape = {
  ...PgEnvShape,
  /** Direct (non-pooled) Postgres port of DBOS (LISTEN/NOTIFY + session SET need a session connection). */
  PG_DIRECT_PORT: Port.optional(),
  CORE_HTTP_PORT: Port.default(8787),
  /** L2 query embeddings through RTE-matching.embed (off: pg_trgm only, zero model calls). */
  MATCHING_EMBEDDINGS: z.enum(['on', 'off']).default('off'),
  VALKEY_URL: z.url({ protocol: /^rediss?$/ }),
  ...ValkeyCaEnvShape,
  /**
   * ENG-T5 vault object store (MinIO): the public endpoint (a browser's), the internal one (this process's own reads and writes) and the sandbox's, a CA to trust, a
   * region and an access key id; the secret key is the `s3_secret_access_key` secret. Both of S3_ENDPOINT / S3_ACCESS_KEY_ID or neither: the Azure profile has no S3.
   */
  ...S3EndpointEnvShape,
  S3_REGION: z.string().min(1).default('eu-central-1'),
  S3_ACCESS_KEY_ID: z.string().min(1).optional(),
  /** Where core reaches the doc-sandbox (the local `sbx-gateway` forwarder; prod transport is T8). Unset = no document pipeline. */
  SANDBOX_URL: HttpUrl.optional(),
  /** How many sandbox jobs may run at once = the pool size behind the `doc-sandbox` queue (T8 raises it with the pool). */
  SANDBOX_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(1),
  /** `feature.essay_review` (GR-AI-034): off answers 503 on the essay-review routes. */
  FEATURE_ESSAY_REVIEW: z.enum(['on', 'off']).default('off'),
  VAULT_QUARANTINE_BUCKET: z.string().min(3).default('quarantine'),
  VAULT_CLEAN_BUCKET: z.string().min(3).default('clean-vault'),
  VAULT_EXPORTS_BUCKET: z.string().min(3).default('exports'),
  /** Public origin of the student app (magic links point at `${origin}/auth/magic#token=...`). Defaults to the dev server for the dev-test profile only (`resolvePublicOrigins`). */
  APP_PUBLIC_ORIGIN: OriginUrl.optional(),
  /** Public origin of the marketing site (the apex): mailbox pages `/{locale}/unsubscribe/#u=` and `/{locale}/reminders/mute/#m=`, the one-click unsubscribe endpoint. Defaults to `https://<PUBLIC_BASE_DOMAIN>`. */
  PUBLIC_SITE_ORIGIN: OriginUrl.optional(),
  /** Username of the student bot (no `@`): the `/cmd@bot` suffix Telegram appends in groups and the `t.me` deep link are derived from it. */
  TELEGRAM_BOT_USERNAME: z
    .string()
    .regex(/^[A-Za-z][A-Za-z0-9_]{4,31}$/)
    .default('PrometheusEduBot'),
  /** Header carrying the client IP. Production profiles require `x-prom-client-ip` (the edge's own header, `checkClientIpHeader`); dev-test: unset = socket. */
  CLIENT_IP_HEADER: z
    .string()
    .regex(/^[a-z0-9-]+$/)
    .optional(),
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
  /**
   * The operator's campaign kill switch (ADR-S-T7-23b). Unset: campaigns are on. Its former name `FOUNDING_BETA_ENABLED` is REMOVED (ADR-S-T8-01): a process that still
   * carries it refuses to boot (`CONFIG_KEY_REMOVED`), so a campaign can never be switched on or off by a name nobody reads any more.
   */
  CAMPAIGNS_ENABLED: z.enum(['true', 'false']).optional(),
  /**
   * Networks whose one address stands for many students (a school, a mobile operator), comma-separated CIDR blocks: a campaign allows 5
   * open holds from such an address instead of 2 (ENG-T8 ADR-S-T8-11 item 5). Empty: none.
   */
  TRUSTED_NAT_CIDRS: z.string().default(''),
  /**
   * VAT registration numbers per jurisdiction, e.g. `{"AZ":"1234567890","KZ":"123456789012"}` (TIN strings only).
   * Absent KZ / GE / UZ: checkouts are refused with 422 VAT_REGISTRATION_PENDING (fail closed); AZ is mandatory
   * under AZ_VAT_REGIME=POST_STS_INCLUSIVE; UA charges 20% only when its TIN is set.
   */
  VAT_REGISTRATIONS_JSON: z.string().default('{}'),
  /** ENG-T5 section 2.1: the one public domain; `pay.`, `app.`, `ops.` and `hooks.` hang off it. */
  PUBLIC_BASE_DOMAIN: PublicBaseDomain.optional(),
  /** Origin of parent pay links; defaults to `https://pay.${PUBLIC_BASE_DOMAIN}`. */
  PAY_PUBLIC_ORIGIN: HttpUrl.optional(),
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
   * CB-05 (WF-15): the UAH per EUR rate the UA retained-gross line is measured with (the spec states that line in UAH and the books are in EUR). No default, and REQUIRED in
   * every production profile (the process refuses to boot without it: a legal-threshold breaker whose UA half can never fire must not run silently). Under dev-test an
   * absent rate leaves the UA line `NOT_CONFIGURED` on the breaker board instead of guessing one.
   */
  BREAKER_UAH_PER_EUR: z.coerce.number().positive().max(1000).optional(),
  /** The origin the admin plane's WebAuthn assertions are audited against (the ops-api's `OPS_ORIGIN`; default `https://ops.<PUBLIC_BASE_DOMAIN>`). */
  OPS_ORIGIN: HttpUrl.optional(),
};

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
  /** `TRUSTED_NAT_CIDRS`, parsed: `[network address, prefix length]`. */
  readonly trustedNatCidrs: ReadonlyArray<readonly [string, number]>;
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

/** What both compositions share. Every composition module that is not specific to dev or prod takes this type. */
export interface CoreConfig {
  readonly profile: InfraProfile;
  readonly postgres: {
    readonly host: string;
    readonly port: number;
    readonly database: string;
    readonly sslmode: 'disable' | 'require' | 'verify-full';
    /** The CA the pool, DBOS and every migrator connection trust; set only with `verify-full`. */
    readonly caPath?: string;
    /** DBOS connects here as dbos_sys, never through a pooler. */
    readonly directPort: number;
  };
  readonly httpPort: number;
  readonly embeddings: boolean;
  /** Dev/test endpoints (`/api/v1/dev/*`): dev-test only (LOW-5); always false in a production profile. */
  readonly devEndpoints: boolean;
  readonly valkeyUrl: string;
  /** The CA of Valkey's certificate (self-hosted); `undefined` when the system roots apply. */
  readonly valkeyCaPath?: string;
  /** The vault's object store: S3-compatible (MinIO) or an Azure blob account; `undefined` only under dev-test, which may run without one. */
  readonly vaultBlobs: VaultConfig | undefined;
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

/** dev-test: the dev composition's fakes and a secrets directory. */
export interface DevCoreConfig extends CoreConfig {
  readonly profile: 'dev-test';
  readonly vaultBlobs: S3VaultConfig | undefined;
  readonly secretsDir: string;
  readonly mockOidcUrl: string;
  readonly oidcClientIds: { readonly GOOGLE: readonly string[]; readonly APPLE: readonly string[] };
  readonly mailpit: { readonly host: string; readonly port: number };
  /** The local provider fake; `webhookUrl` is honoured only when `events` is `auto`. */
  readonly mailFake: { readonly events: 'auto' | 'off'; readonly webhookUrl: string | undefined };
}

/** self-hosted | azure: the production composition. */
export interface ProdCoreConfig extends CoreConfig {
  readonly profile: ProductionProfile;
  readonly devEndpoints: false;
  readonly secrets: SecretsLocation;
  readonly deployment: DeploymentFacts;
  /** `deployment.edgeMode` without the `undefined`: the core always knows its edge. */
  readonly edgeMode: EdgeMode;
  readonly vendors: VendorCapabilities;
  readonly ai: AiConfig;
  readonly imprint: Imprint | undefined;
  /** M-13: the explicit state of the document pipeline; `enabled: false` is legal in a rehearsal only. */
  readonly documents: DocumentChecking;
  /** T8 P17.3: the store of the erasure exports. */
  readonly erasuresExport: ErasuresExportConfig;
}

export function issues(error: z.ZodError, fallback: string): ConfigError {
  return new ConfigError(error.issues.map((i) => `${i.path.join('.') || fallback}: ${i.message}`));
}

function breakerFxIssue(profile: string, uahPerEur: number | undefined): string | undefined {
  return !isDevTestProfile(profile) && uahPerEur === undefined
    ? `BREAKER_UAH_PER_EUR: required when INFRA_PROFILE=${profile} (CB-05's UA line cannot be measured without it; only the dev-test profile may run without)`
    : undefined;
}

/** The CB-05 rule (reviewer M-2): outside dev-test the UAH per EUR rate must be set, or the process refuses to boot. Takes the profile as text so callers of either name pass. */
export function assertBreakerFxConfigured(profile: string, uahPerEur: number | undefined): void {
  const issue = breakerFxIssue(profile, uahPerEur);
  if (issue !== undefined) throw new ConfigError([issue]);
}

type Parsed = z.output<z.ZodObject<typeof CommonShape>>;

/** Everything that is the same in both loaders, after the profile-specific rules have been applied by the caller. */
export function buildCommon(
  e: Parsed,
  profile: InfraProfile,
  tls: PgTls,
  edgeMode: EdgeMode | undefined,
  refusals: Refusals,
): (CoreConfig & { readonly vaultBlobs: S3VaultConfig | undefined }) | undefined {
  const domain = resolvePublicBaseDomain(profile, e.PUBLIC_BASE_DOMAIN);
  if (!domain.ok) {
    refusals.addPlain(domain.issue);
    return undefined;
  }
  const origins = resolvePublicOrigins(
    profile,
    { appPublicOrigin: e.APP_PUBLIC_ORIGIN, publicSiteOrigin: e.PUBLIC_SITE_ORIGIN },
    domain.domain,
    edgeMode,
  );
  if (!origins.ok) for (const issue of origins.issues) refusals.addPlain(issue);
  const opsOrigin = resolveOpsOrigin(profile, e.OPS_ORIGIN, domain.domain, edgeMode);
  if (!opsOrigin.ok) refusals.addPlain(opsOrigin.issue);
  checkClientIpHeader(profile, e.CLIENT_IP_HEADER, refusals);
  const fx = breakerFxIssue(profile, e.BREAKER_UAH_PER_EUR);
  if (fx !== undefined) refusals.addPlain(fx);
  if ((e.S3_ENDPOINT === undefined) !== (e.S3_ACCESS_KEY_ID === undefined))
    refusals.addPlain('S3_ENDPOINT / S3_ACCESS_KEY_ID: set both (MinIO) or neither');
  const s3 = resolveS3Endpoints(profile, e, refusals);
  checkValkeyTls(profile, { url: e.VALKEY_URL, caPath: e.VALKEY_CA_PATH }, refusals);
  const trustedNatCidrs = parseCidrList(e.TRUSTED_NAT_CIDRS);
  if (trustedNatCidrs === undefined)
    refusals.addPlain('TRUSTED_NAT_CIDRS: comma-separated CIDR blocks such as 203.0.113.0/24');
  let vatTin: CommerceSettings['vatTin'] = {};
  try {
    vatTin = parseVatTin(e.VAT_REGISTRATIONS_JSON, e.AZ_VAT_REGIME);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    for (const issue of error.issues) refusals.addPlain(issue);
  }
  if (!origins.ok || !opsOrigin.ok || trustedNatCidrs === undefined) return undefined;
  return {
    profile,
    postgres: {
      host: e.PG_HOST,
      port: e.PG_PORT,
      database: e.PG_DATABASE,
      sslmode: tls.sslmode,
      ...(tls.caPath === undefined ? {} : { caPath: tls.caPath }),
      directPort: e.PG_DIRECT_PORT ?? e.PG_PORT,
    },
    httpPort: e.CORE_HTTP_PORT,
    embeddings: e.MATCHING_EMBEDDINGS === 'on',
    devEndpoints: profile === 'dev-test',
    valkeyUrl: e.VALKEY_URL,
    ...(e.VALKEY_CA_PATH === undefined ? {} : { valkeyCaPath: e.VALKEY_CA_PATH }),
    vaultBlobs:
      s3 === undefined || e.S3_ACCESS_KEY_ID === undefined
        ? undefined
        : {
            kind: 's3',
            endpoint: s3.publicEndpoint,
            internalEndpoint: s3.internalEndpoint,
            sandboxEndpoint: s3.sandboxEndpoint,
            ...(s3.caPath === undefined ? {} : { caPath: s3.caPath }),
            region: e.S3_REGION,
            accessKeyId: e.S3_ACCESS_KEY_ID,
            quarantineBucket: e.VAULT_QUARANTINE_BUCKET,
            cleanVaultBucket: e.VAULT_CLEAN_BUCKET,
            exportsBucket: e.VAULT_EXPORTS_BUCKET,
          },
    sandboxUrl: e.SANDBOX_URL,
    sandboxConcurrency: e.SANDBOX_CONCURRENCY,
    features: { essayReview: e.FEATURE_ESSAY_REVIEW === 'on' },
    publicBaseDomain: domain.domain,
    appPublicOrigin: origins.origins.appPublicOrigin,
    publicSiteOrigin: origins.origins.publicSiteOrigin,
    telegramBotUsername: e.TELEGRAM_BOT_USERNAME,
    clientIpHeader: e.CLIENT_IP_HEADER,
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
    opsWebAuthn: { rpId: `ops.${domain.domain}`, origin: opsOrigin.origin },
    commerce: {
      catalog: e.PRICING_CATALOG,
      azVatRegime: e.AZ_VAT_REGIME,
      campaignsEnabled: e.CAMPAIGNS_ENABLED !== 'false',
      trustedNatCidrs,
      vatTin,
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

const ProdEnv = z.object({
  INFRA_PROFILE: z.enum(['self-hosted', 'azure']),
  ...CommonShape,
  /** self-hosted: the per-service secrets directory (read-only mount). */
  SECRETS_DIR: AbsolutePath.optional(),
  /** azure: Key Vault. */
  AZURE_KEY_VAULT_URL: z.url({ protocol: /^https$/ }).optional(),
  /** azure: the client id of this process's managed identity, and the vault's blob account. */
  AZURE_CLIENT_ID: z.guid().optional(),
  AZURE_BLOB_ACCOUNT_URL: AzureBlobAccountUrl.optional(),
  ...ErasuresExportEnvShape,
  EDGE_MODE: EdgeModeEnv,
});

/**
 * The production loader (`self-hosted` | `azure`). Every rule of ADR-S-T8-01 is checked and all violations are reported together, each under its code; the process
 * does not start on any of them. The marker check `REHEARSAL_DATA_PRESENT` needs the database and is made at boot by the entry (`assertDeploymentMarker`).
 */
export function loadProdCoreConfig(env: Readonly<Record<string, string | undefined>>): ProdCoreConfig {
  const parsed = ProdEnv.safeParse(withoutBlank(env, BLANK_AS_UNSET_KEYS));
  if (!parsed.success) throw issues(parsed.error, 'INFRA_PROFILE');
  const e = parsed.data;
  const profile = e.INFRA_PROFILE;
  const refusals = new Refusals();
  removedKeyRefusals(env, refusals);
  for (const [name, value] of [
    ['STRIPE_WEBHOOK_AWAIT_MS', e.STRIPE_WEBHOOK_AWAIT_MS],
    ['VOICE_WEBHOOK_AWAIT_MS', e.VOICE_WEBHOOK_AWAIT_MS],
  ] as const)
    if (value > PRODUCTION_WEBHOOK_AWAIT_MAX_MS)
      refusals.addPlain(
        `${name}: at most ${String(PRODUCTION_WEBHOOK_AWAIT_MAX_MS)} ms when INFRA_PROFILE=${profile} (a longer wait can outlast the 20 s drain)`,
      );
  const secrets = resolveSecretsLocation(profile, e, refusals);
  const tls = resolvePgTls(profile, { sslmode: e.PG_SSLMODE, sslrootcert: e.PG_SSLROOTCERT }, refusals);
  const deployment = loadDeployment(env, profile, refusals, { edgeModeRequired: true });
  const vendors = loadVendorCapabilities(env, deployment, refusals);
  const ai = loadDeploymentAiConfig(env, deployment, refusals);
  requireExplicitSettings(env, profile, vendors.telegram, refusals);
  const documents = resolveDocumentChecking(env, deployment, refusals);
  const common = buildCommon(e, profile, tls, e.EDGE_MODE, refusals);
  const account =
    profile === 'azure' && common !== undefined
      ? resolveAzureBlobAccount(e, common.publicBaseDomain, refusals)
      : undefined;
  const erasuresExport = resolveErasuresExport(profile, e, refusals);
  const imprint = resolveImprint(
    env,
    { edgeMode: e.EDGE_MODE, domain: common?.publicBaseDomain ?? e.PUBLIC_BASE_DOMAIN ?? '' },
    refusals,
  );
  refusals.throwIfAny();
  if (common === undefined || secrets === undefined || ai === undefined || erasuresExport === undefined)
    throw new ConfigError(['unreachable: a refusal is recorded whenever a part is absent']);
  return {
    ...common,
    vaultBlobs:
      account === undefined
        ? common.vaultBlobs
        : {
            kind: 'azure-blob',
            ...account,
            quarantineBucket: e.VAULT_QUARANTINE_BUCKET,
            cleanVaultBucket: e.VAULT_CLEAN_BUCKET,
            exportsBucket: e.VAULT_EXPORTS_BUCKET,
          },
    profile,
    devEndpoints: false,
    secrets,
    deployment,
    edgeMode: e.EDGE_MODE,
    vendors,
    ai,
    imprint,
    documents,
    erasuresExport,
  };
}

/** `a.b.c.d/nn` or `x:y::/nn`, comma-separated; `undefined` on anything else. */
function parseCidrList(value: string): ReadonlyArray<readonly [string, number]> | undefined {
  const out: Array<readonly [string, number]> = [];
  for (const entry of value
    .split(',')
    .map((v) => v.trim())
    .filter((v) => v !== '')) {
    const [address = '', bits = '', extra] = entry.split('/');
    const version = isIP(address);
    const prefix = Number(bits);
    if (
      version === 0 ||
      extra !== undefined ||
      !/^\d{1,3}$/.test(bits) ||
      prefix > (version === 4 ? 32 : 128)
    )
      return undefined;
    out.push([address, prefix]);
  }
  return out;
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
