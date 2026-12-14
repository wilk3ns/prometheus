import type { ModelRouter } from '@prometheus/ai';
import type { KyselyEconomics } from '@prometheus/ai';
import type { Database } from '@prometheus/db';
import type { ClockPort, IdGen } from '@prometheus/kernel';
import {
  CounselorGate,
  CounselorService,
  KyselyCounselorFacts,
  KyselyCounselorStore,
  KyselySliceCards,
  RouterCounselorModel,
  counselorRoutes,
} from '../modules/counselor/index.js';
import type { CounselorEventsPort, CounselorFeedbackPort } from '../modules/counselor/index.js';
import { scrubText } from '@prometheus/kernel';
import type { CounselorTurnPort } from '../modules/msg/index.js';
import type { IncidentSinkPort } from '../modules/ops/index.js';
import type { AllowHostsSource } from '../modules/intake/index.js';
import type { RouteSpec } from '../http/context.js';
import type { CoreAdapters } from './adapters.js';
import { TelegramCounselor } from './telegram-counselor.js';

/** The two rate-card SKUs the counselor legs are priced from (migration 0019): the EU endpoints, never the vendors' list prices. */
export const COUNSELOR_RATE_SKUS = {
  primary: { provider: 'vertex-ai-eu', sku: 'gemini-2.5-flash-lite' },
  hedge: { provider: 'azure-openai-eu', sku: 'gpt-4.1-mini' },
} as const;

export interface CounselorWiring {
  readonly service: CounselorService;
  /** What the msg module's Telegram bot hands the linked chat's text to. */
  readonly telegramTurns: CounselorTurnPort;
  routes(): readonly RouteSpec[];
}

/**
 * The counselor's composition (TC-19 F-12 / F-29). The two EU prices are read ONCE from `econ.rate_card` and the boot fails when either is
 * missing: a leg is never reserved or metered at 0. The model port sees only the router; the tools are read-only adapters; the incident port
 * is the ops module's.
 */
export async function wireCounselor(deps: {
  readonly db: Database;
  readonly ids: IdGen;
  readonly clock: ClockPort;
  readonly adapters: CoreAdapters;
  readonly router: ModelRouter;
  readonly economics: KyselyEconomics;
  readonly incidents: IncidentSinkPort;
  readonly hosts: AllowHostsSource;
  /** The feedback engine's offer for a web answer (`_feedback_prompt`). */
  readonly feedback: CounselorFeedbackPort;
  /** Server-authoritative telemetry of the turns (enums only). */
  readonly events: CounselorEventsPort;
  readonly log: (event: Record<string, unknown>) => void;
}): Promise<CounselorWiring> {
  const { db, ids, clock, adapters, log } = deps;
  const [primary, hedge] = await Promise.all([
    deps.economics.legPrice(COUNSELOR_RATE_SKUS.primary.provider, COUNSELOR_RATE_SKUS.primary.sku),
    deps.economics.legPrice(COUNSELOR_RATE_SKUS.hedge.provider, COUNSELOR_RATE_SKUS.hedge.sku),
  ]);
  const facts = new KyselyCounselorFacts(db);
  const store = new KyselyCounselorStore(db, ids);
  const service = new CounselorService({
    store,
    facts,
    cards: new KyselySliceCards(db, log),
    model: new RouterCounselorModel(deps.router, { primary, hedge }),
    gate: new CounselorGate(db, adapters.counter, () => clock.now(), log),
    hosts: deps.hosts,
    rateLimit: adapters.rateLimit,
    incidents: deps.incidents,
    events: deps.events,
    log,
  });
  return {
    service,
    telegramTurns: new TelegramCounselor(service, adapters.telegram, log),
    routes: () =>
      counselorRoutes({
        service,
        history: store,
        facts,
        scrub: (text) => scrubText(text).text,
        feedback: deps.feedback,
      }),
  };
}
