import type { CoreConfig } from '@prometheus/config';
import { sanitizeUntrusted, type ModelRouter } from '@prometheus/ai';
import { ApiError } from '@prometheus/contracts';
import type { Database } from '@prometheus/db';
import type { ClockPort, IdGen } from '@prometheus/kernel';
import type { NoticePort } from '../modules/apps/index.js';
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
  registerDocumentWorkflow,
  vaultRoutes,
  type DocumentWorkflowPort,
  type MrzReferralPort,
} from '../modules/vault/index.js';
import type { CoreAdapters } from './adapters.js';

/** Unconfirmed-upload sweep: a confirmed document whose workflow never started is started again after this long. */
const RESTART_AFTER_MS = 120_000;
const RESTART_BATCH = 100;
const PURGE_BATCH = 500;

export interface VaultWiring {
  /** The vault HTTP routes; every one answers 503 when the document pipeline is not composed (the production object store is T8). */
  readonly routes: () => RouteSpec[];
  /** WF-21: starts WF-04 for confirmed documents that have no run (the process died between the confirm and the start). */
  restartSweep(): Promise<{ readonly restarted: number }>;
  /** WF-21 retention: drops the blob references of documents past `purge_after` (the erasure outbox deletes the objects). */
  retentionSweep(): Promise<{ readonly purged: number }>;
  readonly validation: DocumentWorkflowPort | undefined;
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
  readonly notices: NoticePort;
  readonly referrals: MrzReferralPort;
  readonly mrzPepper: string;
  readonly log: (event: Record<string, unknown>) => void;
}): VaultWiring {
  const { db, ids, clock, config, adapters, log } = deps;
  const now = (): Date => clock.now();
  const season = config.commerce.seasonCode;
  const documentStore = new KyselyDocumentStore(db);
  const essays = new EssayService({
    store: new KyselyEssayStore(db, season),
    model: new RouterEssayModel(deps.router),
    enabled: config.features.essayReview,
    ids,
    normalize: sanitizeUntrusted,
    log,
  });
  if (adapters.vaultStore === undefined || adapters.sandbox === undefined) {
    return {
      validation: undefined,
      routes: () => unavailableRoutes(),
      restartSweep: () => Promise.resolve({ restarted: 0 }),
      retentionSweep: async () => ({ purged: await documentStore.purgeExpired(now(), PURGE_BATCH) }),
    };
  }
  const validator = new DocumentValidator({
    store: new KyselyValidationStore(db, season, now),
    sandbox: adapters.sandbox,
    blobs: adapters.vaultStore,
    erasers: adapters.vaultBlobs,
    vlm: new RouterDocVlm(deps.router),
    referrals: deps.referrals,
    notices: deps.notices,
    mrzPepper: deps.mrzPepper,
    now,
    log,
  });
  const validation = registerDocumentWorkflow(validator);
  const documents = new DocumentService({
    store: documentStore,
    blobs: adapters.vaultStore,
    validation,
    ids,
    now,
  });
  return {
    validation,
    routes: () => vaultRoutes(documents, essays),
    async restartSweep() {
      const due = await documentStore.unstarted(new Date(now().getTime() - RESTART_AFTER_MS), RESTART_BATCH);
      let restarted = 0;
      for (const id of due) {
        if (await validation.hasWorkflow(id)) continue;
        await validation.start(id);
        restarted += 1;
        log({ event: 'DOCUMENT_VALIDATION_RESTARTED_BY_SWEEP', severity: 'P2', documentId: id });
      }
      return { restarted };
    },
    retentionSweep: async () => ({ purged: await documentStore.purgeExpired(now(), PURGE_BATCH) }),
  };
}

const PIPELINE_PATHS: ReadonlyArray<readonly [RouteSpec['method'], string]> = [
  ['POST', '/api/v1/documents/upload-url'],
  ['POST', '/api/v1/documents/:id/confirm'],
  ['GET', '/api/v1/documents/:id'],
  ['POST', '/api/v1/documents/:id/essay-review'],
  ['GET', '/api/v1/essay-reviews/:id'],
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
