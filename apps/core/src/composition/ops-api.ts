import { createHmac } from 'node:crypto';
import type { OpsApiConfig } from '@prometheus/config';
import { isCopyKey } from '@prometheus/copy';
import { assertOpsAdminSealedIn, connectAsOpsApi, type Database } from '@prometheus/db';
import { SimpleWebAuthnVerifier } from '@prometheus/infra-adapters/webauthn';
import { StripeReadPayments } from '@prometheus/infra-adapters/stripe';
import { S3VaultBlobReader } from '@prometheus/infra-adapters/s3-vault';
import { ValkeyRateLimiter, ValkeyStream } from '@prometheus/infra-adapters/valkey';
import {
  SecretNotFoundError,
  type PaymentReadPort,
  type ServerEventPort,
  type SecretsPort,
  type VaultBlobReaderPort,
} from '@prometheus/infra-ports';
import { createUuidV7Generator, systemClock, type IdGen } from '@prometheus/kernel';
import { ClientAddressGate, clientAddressPolicyOf } from '../http/client-address.js';
import { buildOpsApp, type BuiltOpsApp } from '../http/ops-app.js';
import { KyselyApplicationOps, KyselyMinorChecklist, KyselyStage6Store } from '../modules/apps/index.js';
import { FieldDigester } from '../modules/compliance/index.js';
import { KyselyProfileCorrection, canonicalEmail, emailCanonicalHmac } from '../modules/identity/index.js';
import { KyselyDocumentAdmin, guardBlobReaderAgainstL0 } from '../modules/vault/index.js';
import {
  KyselyDisputeUnlock,
  KyselyApplicantOrders,
  KyselyManualRefund,
  KyselyOrderOps,
  KyselyPricingAdmin,
  KyselyCampaignAdmin,
  KyselyPromoMint,
  KyselyRefundApprover,
  KyselySettlementAdmin,
  KyselyMinorCorrection,
  KyselySiblingHold,
  ObligationWriter,
  RefundApprovalStore,
  guardPaymentReadsAgainstL0,
} from '../modules/commerce/index.js';
import {
  CHALLENGE_PURGE_INTERVAL_MS,
  ChallengePurgeJob,
  CuratorRejectionWatch,
  REJECTION_WATCH_INTERVAL_MS,
  KyselyRejectedRequestSource,
  assertCapabilityCatalogue,
  Es256OpsSessionTokens,
  KyselyAdminStore,
  KyselyCrawlerAdminReader,
  KyselyDirectoryReader,
  KyselyEconomicsReader,
  KyselyApplicant360Reader,
  KyselyLookingGlassFullReader,
  KyselyLookingGlassK5Reader,
  KyselyObservatoryFullReader,
  KyselyObservatoryK5Reader,
  KyselyBreakGlassStore,
  KyselyStudioReader,
  KyselyOpenTicketProbe,
  KyselyTicketStore,
  KyselyCuratorInbox,
  KyselyFlagStore,
  KyselyRolePermissionStore,
  RefusalCounters,
  type BreakGlassPort,
  type IntelligencePorts,
  type MoneyOpsPorts,
  type ResolutionPorts,
  type SecurityEvent,
  type SecurityEventSink,
  type DirectorySearchKeys,
} from '../modules/admin/index.js';
import { KyselyCommentModeration, KyselyFeedbackLoop } from '../modules/fb/index.js';
import { KyselyBreakerClear, KyselyChannelSpend } from '../modules/econ/index.js';
import { KyselyAnalyticsOptOut, KyselyExperimentAdmin, ServerEventEmitter } from '../modules/tel/index.js';
import { TicketIncidentSink, type IncidentSinkPort } from '../modules/ops/index.js';
import { HmacRecipientHasher, KyselyHumanMessages, KyselyThreadTakeover } from '../modules/msg/index.js';
import { readRecipientHmacKey } from './msg-secrets.js';
import type { BackgroundJob } from '@prometheus/serve';
import type { BootChecks } from '@prometheus/boot';

export interface OpsApiRuntime extends BuiltOpsApp {
  readonly db: Database;
  /** The readiness probe of the process's Valkey connection. */
  readonly valkey: { ping(): Promise<void> };
  /**
   * The recurring jobs of this process (the spent-challenge purge, the curator rejection watch). The ENTRY starts them (`startManagedServer({ jobs })`, or `startBackgroundJobs` in the dev
   * entry), exactly as `coreJobs` is the core entry's; opening the runtime starts no clock, so an integration harness that opens it is not written to by a timer.
   */
  readonly jobs: readonly BackgroundJob[];
  close(): Promise<void>;
}

/** The HMAC of a client address under the audit key: the audit log keeps this, never the address. */
export function auditIpHmac(key: string): (ip: string | undefined) => string {
  return (ip) =>
    createHmac('sha256', key)
      .update(ip ?? 'unknown')
      .digest('hex');
}

/**
 * The keys of the applicant directory search. The e-mail lookup is `email_canonical_hmac` exactly as the identity module writes it (its canonical form, its pepper), so an operator finds a student by the
 * whole address and never by a fragment; the audit digest is an HMAC under the audit key with its own domain prefix, so it is not the address digest of the audit row's `ip_hmac`.
 */
export function directorySearchKeys(secrets: {
  readonly emailPepper: string;
  readonly auditKey: string;
}): DirectorySearchKeys {
  return {
    canonicalEmail,
    emailHmac: (canonical) => emailCanonicalHmac(secrets.emailPepper, canonical),
    queryDigest: (kind, normalised) =>
      createHmac('sha256', secrets.auditKey)
        .update(`directory-query\x1f${kind}\x1f${normalised}`, 'utf8')
        .digest('hex'),
  };
}

/** A refused login is routine noise (P3: the spike ticket is the page); a database disagreement is P1; a probe of a hard lock is P2. */
const severityOf = (event: SecurityEvent): 'P1' | 'P2' | 'P3' =>
  event.kind === 'STEP_UP_DB_TS_DISAGREE'
    ? 'P1'
    : event.kind === 'MUTATION_THROTTLED' || event.kind === 'LOGIN_REFUSED'
      ? 'P3'
      : 'P2';

/** A security event is one structured log line: a closed reason enum, no address, no credential, no payload (reviewer M-C1 C1 M-3). */
export function logSecurityEvents(log: (event: Record<string, unknown>) => void): SecurityEventSink {
  return {
    record(event) {
      log({
        event: `ADMIN_${event.kind}`,
        severity: severityOf(event),
        ...(event.kind === 'LOGIN_REFUSED' || event.kind === 'STEP_UP_REFUSED'
          ? { reason: event.reason }
          : {}),
        ...(event.kind === 'STEP_UP_REFUSED' || event.kind === 'STEP_UP_DB_TS_DISAGREE'
          ? { action: event.action }
          : {}),
        ...(event.kind === 'STEP_UP_DB_TS_DISAGREE' ? { code: event.code } : {}),
      });
    },
  };
}

/** The fire-and-forget `ServerEventPort` over the emitter (the emitter swallows and logs its own failures). */
export function serverEventPort(emitter: ServerEventEmitter): ServerEventPort {
  return {
    emit: (applicantId, name, props = {}) => {
      void emitter.emit(applicantId, name, props);
    },
  };
}

const logLine = (event: Record<string, unknown>): void => {
  console.log(JSON.stringify(event));
};

/**
 * The commerce side of the economics routes (M2/M6), built ONCE for the process and for the integration tests: each adapter runs INSIDE the admin transaction the runner
 * opened, takes the commerce lock hierarchy itself and calls the 0020 / 0021 definers that prove the step-up in the database. `payments` is the read-only face the
 * settlement resolver needs (the vendor facts of the rules); the real adapter sits behind the no-vendor-call-under-L0 guard.
 */
export function composeMoneyOps(d: {
  readonly db: Database;
  readonly ids: IdGen;
  readonly incidents: IncidentSinkPort;
  readonly log: (event: Record<string, unknown>) => void;
  /** The READ-ONLY vendor face (H-2), or `undefined` when this process has no restricted key: the settlement CLAIM / SETTLE routes then answer 503 and the `ops_admin` CLI is the path. */
  readonly payments: PaymentReadPort | undefined;
}): MoneyOpsPorts {
  const writer = new ObligationWriter(d.ids, d.log);
  const orderOps = new KyselyOrderOps(writer);
  return {
    manualRefunds: new KyselyManualRefund(new RefundApprovalStore(d.ids, d.incidents, d.log), writer),
    siblingHolds: new KyselySiblingHold(d.ids, d.log),
    promos: new KyselyPromoMint(),
    orders: orderOps,
    mail: orderOps,
    settlements: new KyselySettlementAdmin(d.payments, d.db, writer, d.ids, d.log),
  };
}

/**
 * The M7 / M8 side: the four readers of the Looking Glass and the Observatory (a K5 and a FULL one each: the service picks by the caller's disclosure) and the fb module's loop
 * actions. Built ONCE for the process and for the integration tests.
 */
export function composeIntelligence(): IntelligencePorts {
  return {
    lookingGlassK5: new KyselyLookingGlassK5Reader(),
    lookingGlassFull: new KyselyLookingGlassFullReader(),
    observatoryK5: new KyselyObservatoryK5Reader(),
    observatoryFull: new KyselyObservatoryFullReader(),
    feedbackEvents: new KyselyFeedbackLoop(),
    moderation: new KyselyCommentModeration(),
    openTickets: new KyselyOpenTicketProbe(),
  };
}

/**
 * The owning modules' side of the M3 routes (student 360, document override, profile correction, staff messages, application actions, dispute unlock), built ONCE for the process and
 * for the integration tests. Each adapter runs INSIDE the admin transaction. `vaultReader` is the read-only face of the vault's clean bucket, when the process has one: without it the break-glass document
 * view answers `download_url: null` (its facts are still audited and served). `digester` seals the Stage 6 attestation an operator's `mark-submitted` appends.
 */
export function composeResolutionOps(d: {
  readonly db: Database;
  readonly ids: IdGen;
  readonly now: () => Date;
  readonly digester: FieldDigester;
  /** Keys the recipient identifier of a staff message pushed to the student's Telegram chat. */
  readonly recipientHasher: HmacRecipientHasher;
  readonly incidents: IncidentSinkPort;
  readonly log: (event: Record<string, unknown>) => void;
  readonly vaultReader?: VaultBlobReaderPort;
}): { readonly resolution: ResolutionPorts; readonly grants: BreakGlassPort } {
  return {
    grants: new KyselyBreakGlassStore(),
    resolution: {
      view: new KyselyApplicant360Reader(),
      documents: new KyselyDocumentAdmin(d.now),
      documentLinks: d.vaultReader,
      profiles: new KyselyProfileCorrection(),
      minorOrders: new KyselyMinorCorrection(new ObligationWriter(d.ids, d.log), d.incidents),
      minorChecklists: new KyselyMinorChecklist({ ids: d.ids, log: d.log }),
      messages: new KyselyHumanMessages(d.ids, d.recipientHasher),
      applications: new KyselyApplicationOps(new KyselyStage6Store(d.db, d.ids, d.now, d.digester)),
      disputes: new KyselyDisputeUnlock(d.log),
    },
  };
}

/** The one Stripe credential the ops-api may hold: a restricted key with Disputes and Refunds read only (H-2). It never reads `stripe_secret_key` or `stripe_webhook_secret`. */
export const STRIPE_OPS_READ_KEY = 'stripe_ops_read_key';

/**
 * The read-only vendor port, or `undefined` when the key does not exist yet (T8 creates it): the settlement routes then answer 503 `VENDOR_FACTS_UNAVAILABLE` and the `ops_admin` CLI stays
 * the way to resolve an obligation. A key that EXISTS must be a restricted key, and a local placeholder outside the local profile fails the boot (never a silent fallback to a full key).
 */
export async function openStripeReadPort(
  secrets: SecretsPort,
  profile: OpsApiConfig['infraProfile'],
): Promise<PaymentReadPort | undefined> {
  let key: string;
  try {
    key = (await secrets.getSecret(STRIPE_OPS_READ_KEY)).trim();
  } catch (error) {
    if (error instanceof SecretNotFoundError) return undefined;
    throw error;
  }
  if (!/^rk_(test|live)_[A-Za-z0-9_]{8,}$/u.test(key))
    throw new Error(`${STRIPE_OPS_READ_KEY} must be a Stripe restricted key (rk_...)`);
  if (profile !== 'dev-test' && key.startsWith('rk_test_local_'))
    throw new Error(`${STRIPE_OPS_READ_KEY} is a local placeholder outside the dev-test profile`);
  return guardPaymentReadsAgainstL0(new StripeReadPayments({ restrictedKey: key }));
}

/** The one object-store credential the ops-api holds: the key of the `ops-read` user (GET on the clean bucket, nothing else). It never reads the application's or the curator's key. */
export const S3_OPS_READ_KEY = 's3_ops_read_secret_access_key';

/**
 * The vault reader of this process, or `undefined` when it is not configured (`S3_OPS_READ_USER` unset: dev-test without an object store, and azure until P16 binds its own adapter). A configured reader
 * whose key is missing fails the boot. Behind the no-vendor-call-under-L0 guard; `destroy` releases the signing client.
 */
export async function openVaultReader(
  config: OpsApiConfig['vaultReader'],
  secrets: SecretsPort,
): Promise<{ readonly port: VaultBlobReaderPort; destroy(): void } | undefined> {
  if (config === undefined) return undefined;
  const reader = new S3VaultBlobReader({
    ...config,
    secretAccessKey: (await secrets.getSecret(S3_OPS_READ_KEY)).trim(),
  });
  return { port: guardBlobReaderAgainstL0(reader), destroy: () => reader.destroy() };
}

/**
 * Composition of the ops-api process (TC-19 F-04, `ops-server.ts`): its OWN pool as `ops_api_server` (verified at connect: it inherits `app_core`
 * and `ops_api`, holds NO `ops_admin` membership and is not a wiki_writer), the WebAuthn verifier, the Valkey rate limiter
 * and the `aud = 'ops'` session key. Nothing here is reachable from the public core's composition.
 */
export async function openOpsApi(
  config: OpsApiConfig,
  secrets: SecretsPort,
  /** REQUIRED (R1 H-1 residual): checks that need the database (production entries: the rehearsal marker). Run right after the connection is verified; a throw closes the pool and ends the boot. The dev entry passes `noBootChecks`. */
  bootChecks: BootChecks,
): Promise<OpsApiRuntime> {
  const db = await connectAsOpsApi({
    host: config.postgres.host,
    port: config.postgres.port,
    database: config.postgres.database,
    user: config.postgres.user,
    password: config.postgres.password,
    sslmode: config.postgres.sslmode,
    ...(config.postgres.caPath === undefined ? {} : { caPath: config.postgres.caPath }),
    applicationName: 'ops-api',
    maxConnections: 5,
  });
  // production only (`deployment` exists for the production profiles): no ops_local / migrator_local login may hold ops_admin here, and the rehearsal marker is read (ADR-S-T8-02, A1 H-2)
  try {
    if (config.deployment !== undefined) await assertOpsAdminSealedIn(db);
    await bootChecks(db);
  } catch (error) {
    await db.destroy();
    throw error;
  }
  const rateLimit = new ValkeyRateLimiter(config.valkeyUrl, undefined, config.valkeyCaPath);
  const telemetryStream = new ValkeyStream(config.valkeyUrl, undefined, config.valkeyCaPath);
  const clock = systemClock;
  const ids = createUuidV7Generator(clock);
  const store = new KyselyAdminStore(db);
  await assertCapabilityCatalogue(store); // the database seed must be the code's catalogue, else the service does not start
  const incidents = new TicketIncidentSink(db, ids);
  const purge = new ChallengePurgeJob(store, logLine);
  const rejectionWatch = new CuratorRejectionWatch(new KyselyRejectedRequestSource(db), incidents, logLine);
  const jobs: readonly BackgroundJob[] = [
    {
      name: 'admin-challenge-purge',
      intervalMs: CHALLENGE_PURGE_INTERVAL_MS,
      run: () => purge.tick(),
      onError: (error) =>
        logLine({
          event: 'ADMIN_CHALLENGE_PURGE_FAILED',
          severity: 'P3',
          error: error instanceof Error ? error.name : 'unknown',
        }),
    },
    {
      name: 'curator-rejection-watch',
      intervalMs: REJECTION_WATCH_INTERVAL_MS,
      run: () => rejectionWatch.tick(),
      onError: (error) =>
        logLine({
          event: 'WIKI_REJECTION_WATCH_FAILED',
          severity: 'P2',
          error: error instanceof Error ? error.name : 'unknown',
        }),
    },
  ];
  const vaultReader = await openVaultReader(config.vaultReader, secrets);
  const built = buildOpsApp({
    store,
    verifier: new SimpleWebAuthnVerifier(),
    tokens: await Es256OpsSessionTokens.fromPrivateJwk(
      await secrets.getSecret('ops_session_es256_private_jwk'),
      () => Math.floor(clock.now().getTime() / 1000),
    ),
    rateLimit,
    ids,
    threads: new KyselyThreadTakeover(ids),
    refunds: new KyselyRefundApprover(new ObligationWriter(ids, logLine), incidents),
    incidents,
    rolePermissions: new KyselyRolePermissionStore(db),
    flags: new KyselyFlagStore(),
    breakers: new KyselyBreakerClear(),
    curatorInbox: new KyselyCuratorInbox(),
    crawler: new KyselyCrawlerAdminReader(db),
    directory: new KyselyDirectoryReader(),
    applicantOrders: new KyselyApplicantOrders(),
    economics: new KyselyEconomicsReader(),
    growth: { experiments: new KyselyExperimentAdmin(), channelSpend: new KyselyChannelSpend() },
    pricing: new KyselyPricingAdmin(() => clock.now()),
    campaigns: new KyselyCampaignAdmin({ now: () => clock.now(), hasCopy: isCopyKey }),
    tickets: new KyselyTicketStore(),
    studio: new KyselyStudioReader(),
    intelligence: composeIntelligence(),
    serverEvents: serverEventPort(
      new ServerEventEmitter({
        stream: telemetryStream,
        optOut: new KyselyAnalyticsOptOut(db),
        ids,
        clock,
        log: logLine,
      }),
    ),
    ...composeResolutionOps({
      db,
      ids,
      now: () => clock.now(),
      digester: new FieldDigester(await secrets.getSecret('compliance_digest_key')),
      recipientHasher: new HmacRecipientHasher(await readRecipientHmacKey(secrets)),
      incidents,
      log: logLine,
      ...(vaultReader === undefined ? {} : { vaultReader: vaultReader.port }),
    }),
    money: composeMoneyOps({
      db,
      ids,
      incidents,
      log: logLine,
      payments: await openStripeReadPort(secrets, config.infraProfile),
    }),
    crawlerPolicy: { publicBaseDomain: config.publicBaseDomain, fixtureHosts: config.fixtureHosts },
    events: new RefusalCounters(logSecurityEvents(logLine), incidents, () => clock.now().getTime(), logLine),
    rpId: config.rpId,
    origin: config.origin,
    ipHmac: auditIpHmac(await secrets.getSecret('ops_audit_ip_hmac_key')),
    directorySearch: directorySearchKeys({
      emailPepper: await secrets.getSecret('identity_email_pepper'),
      auditKey: await secrets.getSecret('ops_audit_ip_hmac_key'),
    }),
    clientAddress: new ClientAddressGate(
      clientAddressPolicyOf(config.infraProfile, config.clientIpHeader),
      logLine,
    ),
  });
  return {
    ...built,
    db,
    valkey: rateLimit,
    jobs,
    async close() {
      await rateLimit.close();
      await telemetryStream.close();
      vaultReader?.destroy();
      await db.destroy();
    },
  };
}
