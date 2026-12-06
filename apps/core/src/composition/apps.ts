import type { CoreConfig } from '@prometheus/config';
import type { Database } from '@prometheus/db';
import type { CachePort } from '@prometheus/infra-ports';
import type { ClockPort, IdGen } from '@prometheus/kernel';
import {
  BlueprintResolver,
  BlueprintRestartSweep,
  KyselyBlueprintStore,
  KyselyBlueprintWiki,
  KyselyNoticeSource,
  NoticeSender,
  applicationTimerHandlers,
  registerBlueprintWorkflow,
  registerNoticeWorkflow,
  type AppsWiring,
  type BlueprintStarter,
  type BlueprintTuning,
  type IneligibilityPort,
} from '../modules/apps/index.js';
import type { CoreAdapters } from './adapters.js';

const VERIFY_REQUEST_TTL_MS = 7 * 86_400_000;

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
  readonly log: (event: Record<string, unknown>) => void;
  /** Test seam for the wait loop timings (production uses the defaults of ENG-T5 4.1). */
  readonly tuning?: BlueprintTuning;
  readonly cache?: CachePort;
  /** Test seam: wraps the starter the settlement handlers AND the restart sweep use (an IT that must withhold or observe starts). */
  readonly wrapStarter?: (real: BlueprintStarter) => BlueprintStarter;
}): AppsWiring {
  const { db, ids, clock, log } = deps;
  const now = (): Date => clock.now();
  const store = new KyselyBlueprintStore(db, ids, now, log);
  const sender = new NoticeSender(
    new KyselyNoticeSource(db),
    deps.adapters.mail,
    deps.config.appPublicOrigin,
    log,
  );
  const notices = registerNoticeWorkflow(sender);
  const resolver = new BlueprintResolver({
    wiki: new KyselyBlueprintWiki(db),
    store,
    ineligibility: deps.ineligibility,
    notices,
    cache: deps.cache,
    now,
    log,
    ...(deps.tuning === undefined ? {} : { tuning: deps.tuning }),
  });
  const real = registerBlueprintWorkflow(resolver, (id) => store.attemptOf(id));
  const starter = deps.wrapStarter === undefined ? real : deps.wrapStarter(real);
  const sweep = new BlueprintRestartSweep(store, starter, now, log);
  return {
    blueprint: starter,
    timerHandlers: applicationTimerHandlers({ store, notices, log }),
    restartSweep: () => sweep.run(),
    pruneVerifyRequests: async () => ({
      pruned: await store.pruneVerifyRequests(new Date(now().getTime() - VERIFY_REQUEST_TTL_MS)),
    }),
  };
}
