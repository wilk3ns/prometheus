import { assertCopyIntegrity } from '@prometheus/copy';
import { pgUrlSslQuery, type AiConfig, type CoreConfig } from '@prometheus/config';
import {
  assertHedgedRoutesServable,
  buildAdapters,
  KyselyEconomics,
  ModelRouter,
  type ModelAdapterPort,
} from '@prometheus/ai';
import type { ModelFamily } from '@prometheus/contracts';
import { assertOpsAdminSealedIn, connectAs, type Database } from '@prometheus/db';
import { createUuidV7Generator, systemClock, type ClockPort } from '@prometheus/kernel';
import type { CoreAdapters } from './composition/adapters.js';
import { wireApps } from './composition/apps.js';
import { KyselyPurchaseHolds, KyselyTierListPrices } from './modules/commerce/index.js';
import { wireCommerce, type CommerceWiring } from './composition/commerce.js';
import { wireMsg, type MsgWiring } from './composition/msg.js';
import { wireOps } from './composition/ops.js';
import { wireScheduledJobs, type ScheduledJobs } from './composition/scheduled-jobs.js';
import {
  SECURITY_WATCH_CONNECTIONS,
  wireSecurityWatch,
  type SecurityWatch,
} from './composition/security-watch.js';
import type { TicketAlertDispatcher } from './modules/ops/index.js';
import { wireVault, type VaultWiring } from './composition/vault.js';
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
  ConversationAttribution,
  IntakeService,
  KyselyIntakeStore,
  PostCallSteps,
  RouterIntakeChat,
  RouterSlotExtractor,
  UnattributedCalls,
  VoiceMeter,
  VoicePolicyGate,
  VoiceReconciler,
  VoiceWebhooks,
  registerPostCallWorkflow,
  voiceCleanupHook,
  intakeTimerHandlers,
  chatTombstoneHook,
  type IntakeStore,
  ClaimReplyGuard,
} from './modules/intake/index.js';
import { OfficialHosts } from './composition/official-hosts.js';
import { wireCounselor } from './composition/counselor.js';
import { wireFeedback } from './composition/feedback.js';
import { wireTelemetry, type TelemetryWiring } from './composition/telemetry.js';
import { CommerceParentOrders } from './composition/parent-orders.js';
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
import {
  KyselyNoticeOutbox,
  type BlueprintStarter,
  type BlueprintTuning,
  type BlueprintWikiPort,
  type NoticeOutbox,
  type Stage6Service,
  type CorrectionService,
} from './modules/apps/index.js';
import { ClientAddressGate, clientAddressPolicyOf } from './http/client-address.js';
import type { SweepJobTable } from './serve/sweep-jobs.js';
import type { RouteSpec } from './http/context.js';
import { BlobErasureDrainer, type DocumentWorkflowOptions } from './modules/vault/index.js';
import {
  KyselyJobClaims,
  TicketIncidentSink,
  readInstanceEpoch,
  type IncidentSinkPort,
} from './modules/ops/index.js';
import { CachedCatalogueReader, KyselyPublicWikiReader, PublicWikiService } from './modules/wikipub/index.js';
import { publicReadThrottle, type PublicReadThrottle } from './http/public-read-throttle.js';
import type { BootChecks } from '@prometheus/boot';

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
  /** The public, read-only Wiki of the programmatic SEO pages (`GET /api/v1/wiki/{countries, universities, programs/:slugOrKey}`). */
  readonly publicWiki: PublicWikiService;
  /** The per-address budget of the anonymous read routes (`/wiki/*`, `/public/price-quote`). */
  readonly publicReadThrottle: PublicReadThrottle;
  readonly clock: ClockPort;
  readonly devEndpoints: boolean;
  /** Where the visitor's address comes from; a production profile refuses a request without one (ENG-T8 client address ruling). */
  readonly clientAddress: ClientAddressGate;
  /** The exact origins a refresh / logout carrying the session cookie may come from (the student app; ADR-S-T7-07). */
  readonly sessionOrigins: readonly string[];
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
  /** LOW-1: voice availability (vendor agent policy verified); re-verified on every sweep. */
  readonly voicePolicy: VoicePolicyGate;
  /** ENG-T4: commerce services, durable workflows, the WF-21 due-timer runner and the compliance store. */
  readonly commerce: CommerceWiring;
  /** ENG-T5 M-C: the document vault (WF-04, upload / confirm / status / essay review routes, WF-21 sweeps). */
  readonly vault: VaultWiring;
  /** T6 M-A1: the durable e-mail outbox, its dispatcher and the Resend delivery webhooks. */
  readonly msg: MsgWiring;
  /** T6 M-A2: pages the ops chat about new P0 / P1 tickets through the separate ops alert bot (the 60 s sweep runs it). */
  readonly opsAlerts: Pick<TicketAlertDispatcher, 'run'>;
  /** T6 M-C3 part 2: WF-15 (CB-01 .. CB-06) and the step-up assertion auditor (both run by the 60 s sweep). */
  readonly scheduled: ScheduledJobs;
  /** The step-up verifier and the ops lock watchdog, on their own connections (T8 P13b). */
  readonly securityWatch: SecurityWatch;
  /** Stage 6 (`/applications`) and the vault routes, handed to `buildApp`. */
  readonly stage6: Stage6Service;
  readonly corrections: CorrectionService;
  readonly vaultRoutes: readonly RouteSpec[];
  readonly msgRoutes: readonly RouteSpec[];
  /** `POST /api/v1/counselor/messages` (T6 M-B1). */
  readonly counselorRoutes: readonly RouteSpec[];
  /** `/api/v1/feedback/*` (T6 M-B2 `fb`). */
  readonly feedbackRoutes: readonly RouteSpec[];
  /** The telemetry engine (T6 M-B2 `tel`): `/api/v1/telemetry/*`, the stream drain and the upkeep. The opt-out write (`PATCH /api/v1/me/privacy`) is the identity module's. */
  readonly telemetry: TelemetryWiring;
  readonly edge: CoreAdapters['edge'];
  /**
   * One sweep, as independent isolated jobs (A1): voice policy re-verification (LOW-1), voice reconciliation,
   * NO_AUDIO deletion re-drive (V1 / HIGH-5), credential TTL purge (HIGH-4), tombstone purge (ENG-T4 Item 1) and the
   * WF-21 due-timer sweep (ENG-T4 §5).
   */
  sweep(): Promise<Record<string, unknown>>;
  /**
   * The jobs `sweep()` runs, by name. Read-only data of the process: nothing in production filters it (the 60 s clock calls `sweep()` with no argument), and the integration harness runs
   * a subset of it through `runSweepJobs` instead of passing an option into the composition.
   */
  readonly sweepJobs: SweepJobTable;
  close(): Promise<void>;
}

export { SWEEP_JOB_NAMES, type SweepJobName, type SweepJobTable } from './serve/sweep-jobs.js';

/**
 * Runs each sweep job on its own: a failing job is reported (`<job>Error`, P2 `SWEEP_JOB_FAILED`) and the rest
 * still run (T4 carry-in A1).
 */
export async function runSweepJobs(
  jobs: Readonly<Record<string, () => Promise<object>>>,
): Promise<Record<string, unknown>> {
  const report: Record<string, unknown> = {};
  for (const [name, job] of Object.entries(jobs)) {
    try {
      report[name] = await job();
    } catch (error) {
      const kind = error instanceof Error ? error.name : 'unknown';
      report[`${name}Error`] = kind;
      log({ event: 'SWEEP_JOB_FAILED', severity: 'P2', job: name, error: kind });
    }
  }
  return report;
}

function log(event: Record<string, unknown>): void {
  // structured operational events only: ids and codes, never applicant data
  console.warn(JSON.stringify({ service: 'core', ...event }));
}

/**
 * Test seams of the composition. Production passes none: WF-02 always runs the DBOS workflow with the defaults of ENG-T5
 * 4.1 (15 s poll, 30 min stall deadline).
 */
export interface CoreRuntimeOptions {
  /** Shortens the WF-02 wait loop (an IT that exercises the stall deadline). */
  readonly blueprintTuning?: Partial<BlueprintTuning>;
  /** Wraps the wiki reader of WF-02 (an IT that must fail the compile or move a node mid-read). */
  readonly blueprintWiki?: (real: BlueprintWikiPort) => BlueprintWikiPort;
  /** Wraps the WF-02 starter that the settlement handlers and the restart sweep use (an IT that must observe or withhold starts). */
  readonly blueprintStarter?: (real: BlueprintStarter) => BlueprintStarter;
  /** Shortens the WF-04 step retry schedules (an IT that must exhaust them). Never set in production. */
  readonly vaultWorkflow?: DocumentWorkflowOptions;
  /** Wraps the ops incident sink (an IT that must observe or replace what modules raise). Never set in production. */
  readonly incidentSink?: (real: IncidentSinkPort) => IncidentSinkPort;
  /**
   * Replaces or removes adapters before anything is composed from them (an IT that must observe sandbox concurrency, or compose WITHOUT
   * the document pipeline as production does until T8). Never set in production.
   */
  readonly wrapAdapters?: (real: CoreAdapters) => CoreAdapters;
  /** Replaces the model adapters before the router is built (an IT that scripts a vendor failure, a slow primary or a hostile answer). Never set in production. */
  readonly wrapModelAdapters?: (
    real: Readonly<Record<ModelFamily, ModelAdapterPort>>,
  ) => Readonly<Record<ModelFamily, ModelAdapterPort>>;
}

/**
 * `bootChecks` is REQUIRED (R1 H-1 residual): checks that need the database and so cannot be made by the config loader (production entries: the rehearsal marker, `REHEARSAL_DATA_PRESENT`). They run
 * right after the connection is verified and BEFORE anything else is composed; a throw ends the boot, and the pool is closed first. The dev entries pass `noBootChecks`.
 */
export async function openCoreRuntime(
  config: CoreConfig,
  ai: AiConfig,
  composed: CoreAdapters,
  bootChecks: BootChecks,
  options: CoreRuntimeOptions = {},
): Promise<CoreRuntime> {
  // the verbatim legal copy is verified once, whole, before anything is built from it (a drifted catalog must not serve a single request)
  assertCopyIntegrity();
  const adapters = options.wrapAdapters === undefined ? composed : options.wrapAdapters(composed);
  const { secrets } = adapters;
  const password = await secrets.getSecret('app_core_db_password');
  const db = await connectAs('app_core', {
    ...config.postgres,
    password,
    applicationName: 'core',
    maxConnections: 20,
  });
  // production only: a local database holds the dev logins (ops_local) as ops_admin members by design
  if (!config.devEndpoints) await assertOpsAdminSealedIn(db);
  try {
    await bootChecks(db);
  } catch (error) {
    await db.destroy();
    throw error;
  }
  const clock = systemClock;
  const ids = createUuidV7Generator(clock);
  const economics = new KyselyEconomics(db, ids);
  const modelAdapters = await buildAdapters(ai, secrets);
  // live only (replay adapters are always approved): the counselor's hedged route must be servable by BOTH legs, or the process does not start
  if (ai.mode === 'live') assertHedgedRoutesServable(modelAdapters);
  const router = new ModelRouter({
    adapters:
      options.wrapModelAdapters === undefined ? modelAdapters : options.wrapModelAdapters(modelAdapters),
    economics,
  });
  // V1 + LOW-1: voice starts only once the vendor enforces the per-variant duration caps server-side with client
  // overrides disabled; an unverifiable policy disables VOICE only (the core, auth and chat stay up)
  const voicePolicy = new VoicePolicyGate(adapters.voice, log);
  await voicePolicy.verify();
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
  // T6 M-B2: the two engines the counselor reports to; the parent's pay link is bound once commerce exists. Telemetry is wired BEFORE the modules that tell it the funnel steps (T7 M-0.1).
  const parentOrders = new CommerceParentOrders(() => clock.now());
  const claims = new KyselyJobClaims(db);
  const telemetry = wireTelemetry({
    db,
    claims,
    config,
    ids,
    clock,
    adapters,
    parents: parentOrders,
    tokens,
    identityStore,
    log,
  });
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
    events: telemetry.serverEvents,
    log,
    counter: adapters.counter,
  });
  // durable voice workflows are registered before DBOS launches (DBOS requirement)
  const meter = new VoiceMeter(intakeStore, adapters.voice, log);
  const workflow = registerPostCallWorkflow(
    new PostCallSteps(intakeStore, adapters.voice, meter, log),
    config.voice.vendorRetry,
  );
  const unattributed = new UnattributedCalls(intakeStore, meter, workflow, log);
  const ticketSink = new TicketIncidentSink(db, ids);
  const incidents = options.incidentSink === undefined ? ticketSink : options.incidentSink(ticketSink);
  // T6 M-A1: the e-mail outbox is wired before commerce, whose notices and receipts enqueue into it
  const officialHosts = new OfficialHosts(
    { active: () => intakeStore.allowlistedHosts(), deactivated: () => intakeStore.deactivatedHosts() },
    config.publicBaseDomain,
    () => clock.now().getTime(),
  );
  const feedback = await wireFeedback({
    db,
    claims,
    ids,
    clock,
    adapters,
    parents: parentOrders,
    seasonCode: config.commerce.seasonCode,
  });
  const counselor = await wireCounselor({
    db,
    ids,
    clock,
    adapters,
    router,
    economics,
    incidents,
    hosts: officialHosts,
    feedback: feedback.counselorPrompts,
    events: telemetry.counselorEvents,
    log,
  });
  const msg = await wireMsg({
    db,
    ids,
    clock,
    config,
    adapters,
    incidents,
    counselor: counselor.telegramTurns,
    ipRef: (ip) => crypto.opaqueRef('mute-ip', ip),
    log,
  });
  const { opsAlerts } = await wireOps({ db, adapters, log });
  const scheduled = wireScheduledJobs({ db, ids, config, adapters, claims, incidents, log });
  const watchDb = await connectAs('app_core', {
    ...config.postgres,
    password,
    applicationName: 'core-security-watch',
    maxConnections: SECURITY_WATCH_CONNECTIONS,
  });
  const securityWatch = wireSecurityWatch({
    db: watchDb,
    ids,
    opsWebAuthn: config.opsWebAuthn,
    now: () => clock.now(),
    log,
  });
  const noticeOutbox: NoticeOutbox = new KyselyNoticeOutbox(db, (tx, req) => msg.enqueuer.enqueueIn(tx, req));

  // TC-MA3B-C1: read ONCE; a restore or clone of the database never keeps another instance's cache keys
  const cacheEpoch = adapters.blueprintCache === undefined ? undefined : await readInstanceEpoch(db);
  // ENG-T4: commerce workflows are registered here too, before DBOS launches
  const commerce = await wireCommerce({
    db,
    ids,
    clock,
    config,
    adapters,
    idempotency: idempotencyStore,
    outbox: msg.receiptOutbox,
    incidents,
    ipRef: (ip) => crypto.opaqueRef('pay-ip', ip),
    campaignIpRef: (ip) => crypto.opaqueRef('campaign-hold-ip', ip),
    log,
    events: telemetry.serverEvents,
    wireApps: (ineligibility, digester, commerceFacing) =>
      wireApps({
        db,
        ids,
        clock,
        config,
        adapters,
        ineligibility,
        commerce: commerceFacing,
        digester,
        outbox: noticeOutbox,
        incidents,
        pushPortalCheck: (input) => msg.reminderMute.pushPortalCheck(input),
        events: telemetry.serverEvents,
        log,
        ...(options.blueprintTuning === undefined ? {} : { tuning: options.blueprintTuning }),
        ...(adapters.blueprintCache === undefined || cacheEpoch === undefined
          ? {}
          : { cache: adapters.blueprintCache, cacheEpoch }),
        ...(options.blueprintStarter === undefined ? {} : { wrapStarter: options.blueprintStarter }),
        ...(options.blueprintWiki === undefined ? {} : { wrapWiki: options.blueprintWiki }),
      }),
  });
  parentOrders.bind(commerce.orders);
  // ENG-T5 M-C: WF-04 is registered before DBOS launches too
  const vault = wireVault({
    db,
    claims,
    ids,
    clock,
    config,
    adapters,
    router,
    rateLimit: adapters.rateLimit,
    notices: commerce.apps.notices,
    referrals: commerce.mrzReferrals,
    ...(options.vaultWorkflow === undefined ? {} : { workflow: options.vaultWorkflow }),
    incidents,
    mrzPepper: adapters.sandbox === undefined ? '' : await secrets.getSecret('commerce_mrz_pepper'),
    log,
  });
  // F-32: the application module's mute is what the signed e-mail token and the signed Telegram button call
  msg.reminderMute.bind(commerce.apps.reminderMute);
  // WF-21 kinds owned by modules composed after the runner (voice slot expiry, vault retention clocks)
  commerce.dueTimers.register({ ...intakeTimerHandlers(intakeStore, log), ...vault.timerHandlers });
  // D1: chat caps are keyed on an opaque reference of the identity anchor (aligned with the 180-day tombstone)
  const chatAnchorRef = (anchorHmac: string) => crypto.opaqueRef('chat-anchor', anchorHmac);
  const blobDrainer = new BlobErasureDrainer(db, adapters.vaultBlobs, log, vault.validation);
  const profile = new ProfileService({
    store: identityStore,
    crypto,
    rateLimit: adapters.rateLimit,
    clock,
    telegramBotUrl: `https://t.me/${config.telegramBotUsername}`,
    // U-2 sequence (owned by ProfileService): eraser.prepare (D1, quotes, D2, D3a) -> these hooks -> eraser.finalize (D3b)
    cleanupHooks: [
      voiceCleanupHook(intakeStore, workflow),
      chatTombstoneHook(intakeStore, chatAnchorRef, clock),
    ],
    eraser: commerce.eraser,
    // TC-26: the outbox's sealed GUARDIAN / PAYER addresses die with the account, inside its transaction
    erasureParticipants: [
      { name: 'msg-outbox', runIn: (tx, applicantId) => msg.purger.purgeRecipientsIn(tx, applicantId) },
    ],
    // ENG-T5 H5: listeners that run AFTER the erasure committed (the vault drains its blob-erasure outbox)
    afterErasure: [{ name: 'vault-blob-erasure', run: async () => void (await blobDrainer.drain()) }],
    log,
  });
  const intake = new IntakeService({
    events: telemetry.serverEvents,
    replyGuard: new ClaimReplyGuard(officialHosts),
    store: intakeStore,
    chat: new RouterIntakeChat(router),
    matcher: matching,
    bot: adapters.bot,
    voice: adapters.voice,
    voicePolicy,
    ids,
    clock,
    rateLimit: adapters.rateLimit,
    chatBudget: {
      reserve: (key, capUsd, amountUsd, ceilingUsd) =>
        economics.ledger.reserveIn(db, key, 'RTE-intake.chat', capUsd, amountUsd, ceilingUsd),
      settle: async (key, reservedUsd, actualUsd) => {
        await economics.settle(key, reservedUsd, actualUsd);
      },
    },
    opaqueAnchorRef: chatAnchorRef,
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
    attribution: new ConversationAttribution(intakeStore, adapters.voice),
    unattributed,
    nowMs: () => clock.now().getTime(),
    awaitWorkflowMs: config.voice.webhookAwaitMs,
    log,
  });
  const reconciler = new VoiceReconciler(
    { store: intakeStore, voice: adapters.voice, workflow, meter, unattributed, clock, log },
    {
      graceSeconds: config.voice.reconcileGraceSeconds,
      redriveAfterSeconds: config.voice.redriveAfterSeconds,
      escalateAfterDeferrals: config.voice.escalateAfterDeferrals,
    },
  );
  const pg = config.postgres;
  // DBOS owns `dbos_core` as its own role on its own (direct, non-pooled) connection: the app pool's timeouts and
  // its connection budget never touch DBOS, and DBOS never touches the application schemas (consult item 4)
  const dbosPassword = await secrets.getSecret('dbos_sys_db_password');
  await launchCoreDurable(
    `postgres://dbos_sys:${encodeURIComponent(dbosPassword)}@${pg.host}:${pg.directPort}/${pg.database}?${pgUrlSslQuery(pg)}`,
  );
  // a DBOS queue is a row in the system database: it exists only once DBOS has launched
  await vault.prepare();

  const publicWiki = new PublicWikiService(new CachedCatalogueReader(new KyselyPublicWikiReader(db), clock));

  // T4 carry-in A1: independent jobs, each isolated, so one vendor error never halts the purges
  const sweepJobs = {
    voicePolicy: async () => ({ voiceAvailable: await voicePolicy.verify() }),
    voiceReconcile: () => reconciler.reconcile(),
    noAudioRedrive: async () => ({ redriven: await reconciler.redriveDeletions() }),
    credentialPurge: async () => ({ purged: await auth.purgeExpired() }),
    tombstonePurge: async () => ({ tombstonesPurged: await intakeStore.purgeExpiredTombstones() }),
    dueTimers: () => commerce.dueTimers.runDueTimersNow(clock.now()),
    // ENG-T5 M-3: applications still PAID_RESOLVING_REQ after 2 min without a WF-02 run get one
    blueprintRestart: () => commerce.apps.restartSweep(),
    wikiVerifyPrune: () => commerce.apps.pruneVerifyRequests(),
    // ENG-T5 M-C: confirmed uploads whose WF-04 never started; blob retention past `purge_after`
    vaultRestart: () => vault.restartSweep(),
    vaultRetention: () => vault.retentionSweep(),
    // C-1: `P2 SWEEP_STALE:{key}` when a watermark-gated sweep has not succeeded for two periods (an independent job, so a failing sweep still alarms)
    sweepWatch: () => vault.watchSweeps(),
    settlementAudit: () => commerce.audit.run(clock.now()),
    // TC-26 F-1: the VÕS § 55 receipt-age alarm (settle-on-enqueue removed it from the settlement audit)
    receiptWatch: () => msg.receiptWatch.run(),
    // T6 M-A2: the 7-day update_id dedupe purge and spent vault upload links; new P0 / P1 tickets page the ops chat
    telegramPurge: () => msg.purgeTelegram(),
    telegramSpike: () => msg.telegramSpike.run(),
    // TC-20 3.3: OPEN correction requests past their 30 days become EXPIRED
    correctionExpiry: () => commerce.apps.expireCorrections(),
    opsAlerts: () => opsAlerts.run(),
    // T6 M-C3 P2: WF-15 breakers (claimed cluster-wide for 5 minutes) and the independent re-verification of every stored admin assertion (R-STEPUP-1)
    breakers: () => scheduled.breakers.run(),
    assertionAudit: () => scheduled.assertionAudit.run(),
    // T8 0045: the curator's refusals, which point at the ops-api, are paged from here and not by the ops-api
    curatorRejections: async () => ({ raised: await scheduled.curatorRejections.tick() }),
    // T8 P17.2, P17.2b: the age of the oldest work left for the wiki-curator (CURATOR_DOWN)
    curatorDown: () => scheduled.curatorDown.run(),
    // T8 gate R5 (migration 0042): what a step-up submitted, and the core's verdict on it, is kept 30 days
    stepUpPurge: () => securityWatch.stepUps.purge(),
    // T8 P6-4: the age of the malware signatures (P2 after 3 days, P1 after 7)
    scannerSignatures: () => scheduled.signatures.run(),
    // T8 P17.3: the daily export of the erasure ledger, and the page when it is late
    erasuresExport: () => scheduled.erasuresExport.run(),
    // T6 M-B2: monthly `tel` partitions ahead, the 90 d / 180 d purge, the Observatory views REFRESH CONCURRENTLY (each throttled cluster-wide)
    telemetryUpkeep: () => telemetry.upkeep.run(),
    // T6 M-B2: parent feedback tokens expired more than a day ago are deleted (hourly, once per cluster)
    feedbackUpkeep: () => feedback.upkeep.run(),
    // U-T4-1: paused erasure requests whose D3a blocks have cleared are executed by the system
    accountAutoErase: () => profile.autoErasePending(),
    // ENG-T5 H5: the vault's transactional blob-erasure outbox (also kicked after every erasure)
    vaultBlobErasure: () => blobDrainer.drain(),
  } satisfies SweepJobTable;

  return {
    db,
    matching,
    programs: catalog,
    publicWiki,
    publicReadThrottle: publicReadThrottle({
      rateLimit: adapters.rateLimit,
      ipRef: (ip) => crypto.opaqueRef('public-read-ip', ip),
      log,
      clock,
    }),
    clock,
    devEndpoints: config.devEndpoints,
    clientAddress: new ClientAddressGate(clientAddressPolicyOf(config.profile, config.clientIpHeader), log),
    sessionOrigins: [config.appPublicOrigin],
    auth,
    profile,
    intake,
    webhooks,
    matches: new PersistedMatchesService(
      new KyselyPersistedMatches(db),
      new KyselyPurchaseHolds(db),
      { prices: new KyselyTierListPrices(db, config.commerce.catalog), sources: publicWiki, clock },
      telemetry.serverEvents,
    ),
    tokens,
    identityStore,
    idempotencyStore,
    intakeStore,
    reconciler,
    voicePolicy,
    commerce,
    vault,
    stage6: commerce.apps.stage6,
    corrections: commerce.apps.corrections,
    vaultRoutes: vault.routes(),
    msgRoutes: msg.routes(),
    counselorRoutes: counselor.routes(),
    feedbackRoutes: feedback.routes(),
    telemetry,
    msg,
    opsAlerts,
    scheduled,
    securityWatch,
    edge: adapters.edge,
    sweepJobs,
    sweep: () => runSweepJobs(sweepJobs),
    async close() {
      // The settlement driver is NOT stopped here: the entry that starts it (`commerce.driver.start()`) stops it first, as `stopClaiming` of the managed server, so that in-flight attempts finish before this runs
      // (`sigterm-core-drain.it.ts`). A second `stop()` here waited again for a driver that was already stopped, and once the first had been cut off it could add a whole drain to the deadline (R1 M-8).
      await shutdownCoreDurable();
      await adapters.close();
      await watchDb.destroy();
      await db.destroy();
    },
  };
}
