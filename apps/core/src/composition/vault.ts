import type { CoreConfig } from '@prometheus/config';
import { sanitizeUntrusted, type ModelRouter } from '@prometheus/ai';
import { ApiError } from '@prometheus/contracts';
import type { Database } from '@prometheus/db';
import type { RateLimitPort } from '@prometheus/infra-ports';
import type { ClockPort, IdGen } from '@prometheus/kernel';
import type { NoticePort, TimerHandler, TimerKind } from '../modules/apps/index.js';
import {
  KyselySweepWatermark,
  SWEEP_KEYS,
  SweepNoProgressError,
  SweepNotSeededError,
  SweepStaleGuard,
  incidentKey,
  type IncidentSinkPort,
  type JobClaimPort,
} from '../modules/ops/index.js';
import type { RouteSpec } from '../http/context.js';
import {
  DocumentService,
  DocumentValidator,
  EssayService,
  KyselyDocumentStore,
  KyselyEssayStore,
  KyselyValidationStore,
  RouterDocVlm,
  RouterEssayModel,
  UNCONFIRMED_UPLOAD_TTL_MS,
  MAX_REDRIVES,
  planRedrive,
  registerDocumentWorkflow,
  vaultRoutes,
  art9WithdrawalRoutes,
  Art9WithdrawalService,
  KyselyArt9WithdrawalStore,
  type DocumentWorkflowOptions,
  type DocumentWorkflowPort,
  type MrzReferralPort,
  vaultPurgeHandlers,
  handoverExpiryHandlers,
  HandoverService,
  KyselyHandoverStore,
} from '../modules/vault/index.js';
import type { CoreAdapters } from './adapters.js';

/** A confirmed document whose workflow never started is started again after this long. */
const RESTART_AFTER_MS = 120_000;
/** A document that has sat in VALIDATING this long without a live run is re-driven under a fresh run id. */
const STUCK_AFTER_MS = 10 * 60_000;
const RESTART_BATCH = 100;
const PURGE_BATCH = 500;

export interface VaultWiring {
  /** The vault HTTP routes; every one answers 503 when the document pipeline is not composed (the production object store is T8). */
  readonly routes: () => RouteSpec[];
  /**
   * WF-21: starts WF-04 for confirmed documents that have no run (the process died between the confirm and the start), re-drives
   * documents stuck in VALIDATING whose run is gone or finished without a verdict, and deletes upload slots never confirmed.
   */
  restartSweep(): Promise<{
    readonly restarted: number;
    readonly redriven: number;
    readonly abandoned: number;
  }>;
  /**
   * WF-21 retention: starts the retention clock of applicants whose applications all have a final answer (the vault is the only
   * writer of `purge_after`) and drops the blob references of documents past it (the erasure outbox deletes the objects).
   */
  retentionSweep(): Promise<{
    readonly purged: number;
    readonly clocksStarted: number;
    readonly clocksCleared: number;
    /** Clocks of applicants with no decision (closed unanswered / abandoned). */
    readonly clocksUndecided: number;
    /** Clocks of documents moved because an application change made them wrong (recompute). */
    readonly clocksRecomputed: number;
    /** Stage 8 handover archives past their `expires_at` whose timer did not fire (the backstop). */
    readonly exportsExpired: number;
  }>;
  /** The stale-success alarm of the watermark-gated sweeps (`P2 SWEEP_STALE:{key}`): an independent sweep job, so a recompute that keeps failing still alarms. */
  watchSweeps(): Promise<{ readonly stale: boolean }>;
  /** WF-21 `VAULT_PURGE_WARNING_7D` / `VAULT_PURGE_DUE`. */
  readonly timerHandlers: Partial<Record<TimerKind, TimerHandler>>;
  readonly validation: DocumentWorkflowPort | undefined;
  /** Registers the sandbox queue; call once after `launchCoreDurable`. */
  prepare(): Promise<void>;
}

/**
 * Vault wiring (ENG-T5 M-C): WF-04 and its stores, the document / essay services and the WF-21 sweeps. Registers the DBOS
 * workflow, so it must run BEFORE `launchCoreDurable`. The money port (`MrzReferralPort`) comes from the commerce wiring.
 */
export function wireVault(deps: {
  readonly db: Database;
  readonly ids: IdGen;
  readonly clock: ClockPort;
  readonly config: CoreConfig;
  readonly adapters: CoreAdapters;
  readonly router: ModelRouter;
  readonly rateLimit: RateLimitPort;
  readonly claims: JobClaimPort;
  readonly notices: NoticePort;
  readonly referrals: MrzReferralPort;
  readonly mrzPepper: string;
  /** Test seam: shortens the step retry schedules of WF-04 (an IT that must exhaust them). Never set in production. */
  readonly workflow?: DocumentWorkflowOptions;
  /** The ops-owned incident port (the ticket adapter in production). */
  readonly incidents: IncidentSinkPort;
  readonly log: (event: Record<string, unknown>) => void;
}): VaultWiring {
  const { db, ids, clock, config, adapters, log } = deps;
  const now = (): Date => clock.now();
  const season = config.commerce.seasonCode;
  const watermarks = new KyselySweepWatermark(db);
  const documentStore = new KyselyDocumentStore(db, ids, watermarks);
  const staleGuard = new SweepStaleGuard(watermarks, deps.claims, log);
  const watchSweeps = async (): Promise<{ readonly stale: boolean }> => ({
    stale: await staleGuard.check(SWEEP_KEYS.VAULT_RETENTION_RECOMPUTE, config.sweepIntervalMs),
  });
  const handoverStore = new KyselyHandoverStore(db, ids);
  const retention = async () => {
    // clear first: a clock that a new application made stale must not fire in this very tick
    const clocksCleared = await documentStore.clearStaleRetentionClocks(PURGE_BATCH);
    const clocksStarted = await documentStore.startRetentionClocks(PURGE_BATCH);
    const clocksUndecided = await documentStore.startUndecidedClocks(PURGE_BATCH, now());
    // a clock that an application change made wrong moves (an abandoned application closed later), its timers re-armed
    const recomputed = await documentStore.recomputeClocks(PURGE_BATCH, now()).catch((error: unknown) => {
      // a deployment fault (the migration seeds the row) or a run that stood still: a page, not a silent retry (the database refuses to stamp success either way)
      if (error instanceof SweepNotSeededError)
        log({ event: `SWEEP_NOT_SEEDED:${error.key}`, severity: 'P2', key: error.key });
      if (error instanceof SweepNoProgressError)
        log({ event: `SWEEP_NO_PROGRESS:${error.key}`, severity: 'P2', key: error.key });
      throw error;
    });
    const clocksRecomputed = recomputed.moved;
    log({
      event: 'VAULT_RECOMPUTE_TICK',
      severity: 'P3',
      batch: recomputed.batch,
      wrapped: recomputed.wrapped,
    });
    // backstop (ruling 6): a clock that expired an hour ago without its timer firing; the proof of a purge is a log line, not a surviving row
    const overdue = await documentStore.purgeOverdue(PURGE_BATCH);
    for (const documentId of overdue)
      log({ event: 'VAULT_PURGED', severity: 'P3', documentId, via: 'BACKSTOP' });
    // F-16 backstop: an archive past its expiry whose timer was lost (the row's deletion enqueues the object for erasure)
    const exportsExpired = await handoverStore.expireOverdue(PURGE_BATCH);
    return {
      clocksStarted,
      clocksCleared,
      clocksUndecided,
      clocksRecomputed,
      purged: overdue.length,
      exportsExpired,
    };
  };
  const { incidents } = deps;
  // the withdrawal needs the database only: it is served even where the object store is not composed
  const withdrawalRoutes = art9WithdrawalRoutes(
    new Art9WithdrawalService({ store: new KyselyArt9WithdrawalStore(db, incidents), ids, log }),
  );
  const timerHandlers = {
    ...vaultPurgeHandlers({ store: documentStore, notices: deps.notices, log }),
    ...handoverExpiryHandlers({ store: handoverStore, log }),
  };
  const essays = new EssayService({
    store: new KyselyEssayStore(db, season),
    model: new RouterEssayModel(deps.router),
    enabled: config.features.essayReview,
    ids,
    normalize: sanitizeUntrusted,
    log,
  });
  if (adapters.vaultStore === undefined || adapters.sandbox === undefined) {
    // production composition has no object store or sandbox transport until T8: every vault route answers 503 and Stage 6 shows no link
    log({ event: 'VAULT_PIPELINE_NOT_COMPOSED', severity: 'P2' });
    return {
      validation: undefined,
      routes: () => [...unavailableRoutes(), ...withdrawalRoutes],
      prepare: () => Promise.resolve(),
      restartSweep: () => Promise.resolve({ restarted: 0, redriven: 0, abandoned: 0 }),
      retentionSweep: retention,
      watchSweeps,
      timerHandlers,
    };
  }
  const validator = new DocumentValidator({
    store: new KyselyValidationStore(db, season, now),
    sandbox: adapters.sandbox,
    blobs: adapters.vaultStore,
    erasers: adapters.vaultBlobs,
    vlm: new RouterDocVlm(deps.router),
    referrals: deps.referrals,
    incidents,
    notices: deps.notices,
    mrzPepper: deps.mrzPepper,
    now,
    log,
  });
  const validation = registerDocumentWorkflow(validator, {
    sandboxConcurrency: config.sandboxConcurrency,
    ...(deps.workflow ?? {}),
  });
  const documents = new DocumentService({
    store: documentStore,
    blobs: adapters.vaultStore,
    validation,
    rateLimit: deps.rateLimit,
    ids,
    now,
  });
  const handover =
    adapters.vaultStreams === undefined
      ? undefined
      : new HandoverService({
          store: handoverStore,
          links: adapters.vaultStore,
          objects: adapters.vaultStreams,
          exportsEraser: adapters.vaultBlobs.exports,
          rateLimit: deps.rateLimit,
          ids,
          now,
          season,
          log,
        });
  return {
    validation,
    prepare: () => validation.prepare(),
    routes: () => [...vaultRoutes(documents, essays, handover), ...withdrawalRoutes],
    async restartSweep() {
      const due = await documentStore.unstarted(new Date(now().getTime() - RESTART_AFTER_MS), RESTART_BATCH);
      let restarted = 0;
      for (const id of due) {
        if ((await validation.workflowState(id)) !== 'NONE') continue;
        await validation.start(id);
        restarted += 1;
        log({ event: 'DOCUMENT_VALIDATION_RESTARTED_BY_SWEEP', severity: 'P2', documentId: id });
      }
      // TC-14 HIGH-3: a document in VALIDATING whose run is gone or finished without a verdict (the process died, the run ended in
      // ERROR) is re-driven under a fresh run id; a run still queued or running is left alone
      // TC-16 MEDIUM-1: and a VALIDATED document whose effects (link, passport reconcile) never completed: its run ended in ERROR
      // between the verdict and them. The fresh run finds the verdict persisted and performs the effects only.
      const stuckBefore = new Date(now().getTime() - STUCK_AFTER_MS);
      const stuck = [
        ...(await documentStore.stuckValidating(stuckBefore, RESTART_BATCH)),
        ...(await documentStore.stuckEffects(stuckBefore, RESTART_BATCH)),
      ];
      let redriven = 0;
      for (const id of stuck) {
        // the engine's own table decides: any queued or running run (of ANY replica) means leave it; otherwise the next run id
        const plan = planRedrive(await validation.runsOf(id), MAX_REDRIVES);
        if (plan.kind === 'SKIP_ACTIVE') continue;
        if (plan.kind === 'EXHAUSTED') {
          await incidents.raise({
            priority: 'P1',
            category: 'DOCUMENT_REDRIVE_EXHAUSTED',
            dedupeKey: incidentKey('DOC_REDRIVE', id),
            summary: { documentId: id, runs: plan.runs },
          });
          continue;
        }
        await validation.restart(id, plan.run);
        redriven += 1;
        log({ event: 'DOCUMENT_VALIDATION_REDRIVEN_BY_SWEEP', severity: 'P1', documentId: id });
      }
      const abandoned = await documentStore.deleteUnconfirmed(
        new Date(now().getTime() - UNCONFIRMED_UPLOAD_TTL_MS),
        PURGE_BATCH,
      );
      return { restarted, redriven, abandoned };
    },
    retentionSweep: retention,
    watchSweeps,
    timerHandlers,
  };
}

const PIPELINE_PATHS: ReadonlyArray<readonly [RouteSpec['method'], string]> = [
  ['POST', '/api/v1/documents/upload-url'],
  ['POST', '/api/v1/documents/:id/confirm'],
  ['GET', '/api/v1/documents/:id'],
  ['POST', '/api/v1/documents/:id/essay-review'],
  ['GET', '/api/v1/essay-reviews/:id'],
  ['POST', '/api/v1/handover/archive'],
];

function unavailableRoutes(): RouteSpec[] {
  return PIPELINE_PATHS.map(([method, path]) => ({
    method,
    path,
    audience: 'app' as const,
    handler: () => {
      throw new ApiError('SERVICE_UNAVAILABLE', 'the document pipeline is not composed');
    },
  }));
}
