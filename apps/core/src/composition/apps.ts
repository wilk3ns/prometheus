import type { CoreConfig } from '@prometheus/config';
import type { Database } from '@prometheus/db';
import type { CachePort, ServerEventPort } from '@prometheus/infra-ports';
import type { ClockPort, IdGen } from '@prometheus/kernel';
import {
  BlueprintResolver,
  BLUEPRINT_DEAD_GRACE_MS,
  BlueprintRestartSweep,
  KyselyBlueprintStore,
  KyselyBlueprintWiki,
  KyselyNoticeSource,
  KyselyStage6Store,
  CorrectionService,
  KyselyCorrectionStore,
  Stage6Service,
  NoticeSender,
  applicationTimerHandlers,
  registerBlueprintWorkflow,
  registerNoticeWorkflow,
  type AppsWiring,
  type CommerceFacing,
  type PortalCheckPush,
  type BlueprintStarter,
  type BlueprintTuning,
  type NoticeOutbox,
  type BlueprintWikiPort,
  type IneligibilityPort,
  withTuningDefaults,
} from '../modules/apps/index.js';
import type { FieldDigester } from '../modules/compliance/index.js';
import type { IncidentSinkPort } from '../modules/ops/index.js';
import type { CoreAdapters } from './adapters.js';

const VERIFY_REQUEST_TTL_MS = 7 * 86_400_000;
const CORRECTION_SWEEP_BATCH = 500;

/**
 * Apps wiring (ENG-T5 M-B): the WF-02 Blueprint Compiler and WF-07 notice workflows (DBOS, registered here, before the
 * engine launches), their stores, the WF-21 timer handlers and the restart sweep. The money port (`IneligibilityPort`)
 * comes from the commerce wiring, which calls this factory with it, so `apps` never imports `commerce`.
 */
export function wireApps(deps: {
  readonly db: Database;
  readonly ids: IdGen;
  readonly clock: ClockPort;
  readonly config: CoreConfig;
  readonly adapters: CoreAdapters;
  readonly ineligibility: IneligibilityPort;
  /** What commerce implements for WF-02: the frozen material-change baseline and the head-resolution events. */
  readonly commerce: CommerceFacing;
  /** The compliance digest key owner (the Stage 6 WORM row is keyed-digested like every other). */
  readonly digester: FieldDigester;
  /** The e-mail outbox the notices are enqueued in (T6 M-A1b). */
  readonly outbox: NoticeOutbox;
  /** The ops-owned incident port (notice exhaustion raises a P1 ticket). */
  readonly incidents: IncidentSinkPort;
  /** Pushes the portal-check reminder to a linked Telegram chat with its mute button (msg owns the channel). */
  readonly pushPortalCheck?: (input: PortalCheckPush) => Promise<boolean>;
  /** The funnel's server-authoritative events (Stage 6 pack ready, portal submitted). Optional: a composition without analytics wires none. */
  readonly events?: ServerEventPort;
  readonly log: (event: Record<string, unknown>) => void;
  /** Test seam for the wait loop timings (production uses the defaults of ENG-T5 4.1). */
  readonly tuning?: Partial<BlueprintTuning>;
  readonly cache?: CachePort;
  /** `ops.instance_epoch`, read once at boot (required with `cache`). */
  readonly cacheEpoch?: string;
  /** Test seam: wraps the wiki reader WF-02 uses (an IT that makes the compile fail permanently, or moves a node mid-read). */
  readonly wrapWiki?: (real: BlueprintWikiPort) => BlueprintWikiPort;
  /** Test seam: wraps the starter the settlement handlers AND the restart sweep use (an IT that must withhold or observe starts). */
  readonly wrapStarter?: (real: BlueprintStarter) => BlueprintStarter;
}): AppsWiring {
  const { db, ids, clock, log } = deps;
  const now = (): Date => clock.now();
  const store = new KyselyBlueprintStore(db, ids, now, log);
  const noticeSource = new KyselyNoticeSource(db);
  const sender = new NoticeSender(noticeSource, deps.outbox, deps.config.appPublicOrigin);
  const tuning = withTuningDefaults(deps.tuning);
  const notices = registerNoticeWorkflow(sender, deps.incidents, tuning.noticeRetry);
  const realWiki = new KyselyBlueprintWiki(db);
  const resolver = new BlueprintResolver({
    wiki: deps.wrapWiki === undefined ? realWiki : deps.wrapWiki(realWiki),
    store,
    ineligibility: deps.ineligibility,
    notices,
    baselines: deps.commerce.baselines,
    events: deps.commerce.resolution,
    incidents: deps.incidents,
    cache: deps.cache,
    cacheEpoch: deps.cacheEpoch,
    now,
    log,
    tuning,
  });
  const real = registerBlueprintWorkflow(resolver, (id) => store.attemptOf(id), tuning.stepRetry);
  const starter = deps.wrapStarter === undefined ? real : deps.wrapStarter(real);
  // WF-02 leaves by its own stall deadline: a workflow still resolving 10 minutes after that is dead (TECH_CONSULT-12 HIGH-1)
  const sweep = new BlueprintRestartSweep(store, starter, now, log, {
    deadAfterMs: tuning.stallAfterMs + BLUEPRINT_DEAD_GRACE_MS,
  });
  const stage6Store = new KyselyStage6Store(db, ids, now, deps.digester);
  const correctionStore = new KyselyCorrectionStore(db, ids);
  return {
    blueprint: starter,
    stage6: new Stage6Service({
      store: stage6Store,
      blobs: deps.adapters.vaultStore,
      now,
      ...(deps.events === undefined ? {} : { events: deps.events }),
    }),
    corrections: new CorrectionService(correctionStore),
    reminderMute: { mute: (applicationId, outcome) => stage6Store.muteReminders(applicationId, outcome) },
    expireCorrections: () => correctionStore.expireDue(CORRECTION_SWEEP_BATCH),
    notices,
    timerHandlers: applicationTimerHandlers({
      store,
      notices,
      facts: noticeSource,
      incidents: deps.incidents,
      log,
      portalCheck: stage6Store,
      ...(deps.pushPortalCheck === undefined ? {} : { pushPortalCheck: deps.pushPortalCheck }),
      now,
    }),
    restartSweep: () => sweep.run(),
    pruneVerifyRequests: async () => ({
      pruned: await store.pruneVerifyRequests(new Date(now().getTime() - VERIFY_REQUEST_TTL_MS)),
    }),
  };
}
