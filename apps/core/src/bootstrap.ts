import type { AiConfig, CoreConfig } from '@prometheus/config';
import { buildAdapters, KyselyEconomics, ModelRouter } from '@prometheus/ai';
import { connectAs, type Database } from '@prometheus/db';
import { createUuidV7Generator, systemClock, type ClockPort } from '@prometheus/kernel';
import type { CoreAdapters } from './composition/adapters.js';
import { launchCoreDurable, shutdownCoreDurable } from './durable/dbos.js';
import {
  AuthService,
  Es256AccessTokens,
  IdentityCrypto,
  KyselyIdempotencyStore,
  KyselyIdentityStore,
  ProfileService,
  type AccessTokenPort,
  type IdempotencyStore,
  type IdentityStore,
} from './modules/identity/index.js';
import {
  IntakeService,
  KyselyIntakeStore,
  PostCallSteps,
  RouterIntakeChat,
  RouterSlotExtractor,
  VoiceReconciler,
  VoiceWebhooks,
  registerPostCallWorkflow,
  voiceCleanupHook,
  type IntakeStore,
} from './modules/intake/index.js';
import {
  KyselyMatchCatalog,
  KyselyPersistedMatches,
  MatchService,
  PersistedMatchesService,
  RouterQueryEmbedder,
  RouterTriage,
  SqlSimilarity,
  type ProgramListingPort,
} from './modules/matching/index.js';

/**
 * Wiring of apps/core (the only place services are assembled; adapters come from composition/dev.ts or
 * composition/prod.ts). The core connects EXCLUSIVELY as `app_core` (`connectAs` verifies `current_user`) with
 * SELECT-only access to `wiki.*`; its durable workflows run on DBOS schema `dbos_core`. It never imports
 * wiki-curator code or a write-role adapter (dependency-cruiser enforced).
 */
export interface CoreRuntime {
  readonly db: Database;
  readonly matching: MatchService;
  readonly programs: ProgramListingPort;
  readonly clock: ClockPort;
  readonly devEndpoints: boolean;
  readonly clientIpHeader: string | undefined;
  readonly auth: AuthService;
  readonly profile: ProfileService;
  readonly intake: IntakeService;
  readonly webhooks: VoiceWebhooks;
  readonly matches: PersistedMatchesService;
  readonly tokens: AccessTokenPort;
  readonly identityStore: IdentityStore;
  readonly idempotencyStore: IdempotencyStore;
  readonly intakeStore: IntakeStore;
  readonly reconciler: VoiceReconciler;
  /** One sweep: voice reconciliation + vendor re-drive (V1 / HIGH-5) and the credential TTL purge (HIGH-4). */
  sweep(): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

function log(event: Record<string, unknown>): void {
  // structured operational events only: ids and codes, never applicant data
  console.warn(JSON.stringify({ service: 'core', ...event }));
}

export async function openCoreRuntime(
  config: CoreConfig,
  ai: AiConfig,
  adapters: CoreAdapters,
): Promise<CoreRuntime> {
  const { secrets } = adapters;
  const password = await secrets.getSecret('app_core_db_password');
  const db = await connectAs('app_core', {
    ...config.postgres,
    password,
    applicationName: 'core',
    maxConnections: 20,
  });
  const clock = systemClock;
  const ids = createUuidV7Generator(clock);
  const economics = new KyselyEconomics(db, ids);
  const router = new ModelRouter({ adapters: await buildAdapters(ai, secrets), economics });
  // V1: refuse to start unless the vendor enforces the duration cap server-side with client overrides disabled
  await adapters.voice.verifyServerSidePolicy();
  const catalog = new KyselyMatchCatalog(db);
  const matching = new MatchService({
    catalog,
    similarity: new SqlSimilarity(db),
    embedder: config.embeddings ? new RouterQueryEmbedder(router) : undefined,
    triage: new RouterTriage(router),
    clock,
  });

  const identityStore = new KyselyIdentityStore(db, ids);
  const idempotencyStore = new KyselyIdempotencyStore(db);
  const intakeStore = new KyselyIntakeStore(db, ids);
  const crypto = new IdentityCrypto({
    email: await secrets.getSecret('identity_email_pepper'),
    anchor: await secrets.getSecret('identity_anchor_pepper'),
    ip: await secrets.getSecret('identity_ip_pepper'),
  });
  const tokens = await Es256AccessTokens.fromPrivateJwk(
    await secrets.getSecret('jwt_es256_private_jwk'),
    () => Math.floor(clock.now().getTime() / 1000),
  );
  const auth = new AuthService({
    store: identityStore,
    crypto,
    tokens,
    providers: adapters.identityProviders,
    bot: adapters.bot,
    mail: adapters.mail,
    rateLimit: adapters.rateLimit,
    ids,
    clock,
    appPublicOrigin: config.appPublicOrigin,
  });
  // durable voice workflows are registered before DBOS launches (DBOS requirement)
  const workflow = registerPostCallWorkflow(
    new PostCallSteps(intakeStore, adapters.voice, log),
    config.voice.vendorRetry,
  );
  const profile = new ProfileService({
    store: identityStore,
    crypto,
    rateLimit: adapters.rateLimit,
    clock,
    cleanupHooks: [voiceCleanupHook(intakeStore, workflow)],
  });
  const intake = new IntakeService({
    store: intakeStore,
    chat: new RouterIntakeChat(router),
    matcher: matching,
    bot: adapters.bot,
    voice: adapters.voice,
    ids,
    clock,
    rateLimit: adapters.rateLimit,
    chatBudget: {
      reserve: (key, capUsd, amountUsd) => economics.reserve(key, 'RTE-intake.chat', capUsd, amountUsd),
      settle: async (key, reservedUsd, actualUsd) => {
        await economics.settle(key, reservedUsd, actualUsd);
      },
    },
    opaqueApplicantRef: (applicantId) => crypto.opaqueRef('applicant', applicantId),
    config: {
      maxConcurrent: config.voice.maxConcurrent,
      planConcurrency: config.voice.planConcurrency,
      coldTrafficMode: config.voice.coldTrafficMode,
      activeSeason: config.voice.activeSeason,
    },
  });
  const webhooks = new VoiceWebhooks({
    store: intakeStore,
    voice: adapters.voice,
    toolSecret: await secrets.getSecret('voice_tool_shared_secret'),
    matcher: matching,
    extractor: new RouterSlotExtractor(router),
    workflow,
    nowMs: () => clock.now().getTime(),
    awaitWorkflowMs: config.voice.webhookAwaitMs,
  });
  const reconciler = new VoiceReconciler(intakeStore, adapters.voice, workflow, clock, {
    graceSeconds: config.voice.reconcileGraceSeconds,
    redriveAfterSeconds: config.voice.redriveAfterSeconds,
  });
  const pg = config.postgres;
  await launchCoreDurable(
    `postgres://app_core:${encodeURIComponent(password)}@${pg.host}:${pg.port}/${pg.database}?sslmode=${pg.sslmode}`,
  );

  return {
    db,
    matching,
    programs: catalog,
    clock,
    devEndpoints: config.devEndpoints,
    clientIpHeader: config.clientIpHeader,
    auth,
    profile,
    intake,
    webhooks,
    matches: new PersistedMatchesService(new KyselyPersistedMatches(db)),
    tokens,
    identityStore,
    idempotencyStore,
    intakeStore,
    reconciler,
    async sweep() {
      const voice = await reconciler.runOnce();
      const purged = await auth.purgeExpired();
      return { ...voice, purged };
    },
    async close() {
      await shutdownCoreDurable();
      await adapters.close();
      await db.destroy();
    },
  };
}
