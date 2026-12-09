import type { CachePort } from '@prometheus/infra-ports';
import type {
  MaterialBaseline,
  MaterialBaselinePort,
  ResolutionEventsPort,
} from '../../src/modules/apps/index.js';
import type { Incident, IncidentSinkPort } from '../../src/modules/ops/index.js';
import type { Uuid } from '../../src/durable/durable-types.js';
import {
  BlueprintResolver,
  type ApplicationFacts,
  type ApplicationStatusOrMissing,
  type BlueprintHead,
  type BlueprintResolverDeps,
  type BlueprintSources,
  type BlueprintStorePort,
  type BlueprintWikiPort,
  type ConsolidatedCancel,
  type DurableIo,
  type NodeRef,
  type NoticePort,
  type NoticeRequest,
  type OpsReviewMove,
  type OrderSiblingState,
} from '../../src/modules/apps/index.js';
import { uuidOf } from './ids.js';

/**
 * In-memory ports of WF-02 `ResolveBlueprint` (extracted from t5-mb-domain.test.ts so the real-DBOS crash IT drives the SAME fakes):
 * a scripted Wiki (`rounds`), a counting store, a notice sink and an inline or caller-supplied durable runner.
 */

export const ref = (
  layer: NodeRef['layer'],
  nodeKey: string,
  version = 1,
  depth: NodeRef['depth'] = 'DEEP_VERIFIED',
): NodeRef => ({
  layer,
  nodeId: layer === 'CITY' || layer === 'UNIVERSITY' ? nodeKey : uuidOf(nodeKey),
  nodeKey,
  version,
  depth,
});
export const REFS: NodeRef[] = [
  ref('COUNTRY', 'TR:2027-FALL'),
  ref('CITY', 'TR-X'),
  ref('ORIGIN_EQUIVALENCY', 'TR:AZ:GE:CIS_11YR_ATTESTAT:2027-FALL', 3),
  ref('UNIVERSITY', 'u'),
  ref('PROGRAM_SPEC', 'u:bsc:2027-FALL', 2),
];
export const sources = (
  refs: readonly NodeRef[] = REFS,
  over: Partial<BlueprintSources['spec']> = {},
): BlueprintSources => ({
  season: '2027-FALL',
  programId: 'u:bsc',
  citizenship: 'AZ',
  diplomaOrigin: 'GE',
  diplomaType: 'CIS_11YR_ATTESTAT',
  refs,
  country: { rulesPayload: { country_iso2: 'TR' } },
  city: { id: 'TR-X', monthlyLivingMinEur: 300, minorConsents: [] },
  origin: {
    policy: 'DIRECT',
    leadDays: 0,
    ruSectorTranslationExempt: false,
    paperApostilleAccepted: true,
    eApostilleAccepted: true,
    minorConsents: [{ code: 'ORIGIN_FORM', authority: 'A', description: 'd', form_url: null }],
    legalization: {},
  },
  university: {
    id: 'u',
    portalUrl: 'https://portal.example/apply',
    sendsEmailNotifications: false,
    primaryPortalType: 'DIRECT',
    creditCardAccepted: true,
    minorConsents: [],
  },
  housing: null,
  spec: {
    degreeLevel: 'BACHELOR',
    instructionLanguage: 'en',
    tuitionAnnualEur: 4000,
    closeAt: '2027-07-15T21:59:00.000Z',
    qualifiedDocsDeadlineAt: null,
    minGpa100: null,
    acceptedPriorFields: { exact: ['STEM_QRUP_1'], adjacent: [] },
    schooling11yrOverride: null,
    predictedGradesAccepted: true,
    requiredEntranceExams: [],
    programRequirements: {
      upload_caps: { max_mb: 10 },
      document_stages: {
        stage_2: [
          { code: 'TRANSCRIPT_OF_RECORDS', mandatory: false },
          { code: 'bad code!', mandatory: true },
        ],
        stage_1: [
          { code: 'PASSPORT', mandatory: true, constraints: { max_mb: 5, formats: ['PDF'] } },
          { code: 'TRANSCRIPT_OF_RECORDS', mandatory: true, constraints: { max_pages: 8 } },
          'not an object',
        ],
      },
    },
    ...over,
  },
});

export const PROFILE = {
  profile_version: 3,
  citizenship_country: 'AZ',
  residence_country: 'AZ',
  diploma_country: 'GE',
  diploma_type: 'CIS_11YR_ATTESTAT',
  diploma_status: 'ISSUED',
  years_of_schooling: 11,
  gpa_normalized_100: '85',
  math_grade_100: null,
  prior_field_code: 'STEM_QRUP_1',
  prior_instruction_language: 'az',
  target_degree: 'BACHELOR',
  exams: [],
  is_minor: false,
};
export const SPEC_ID = uuidOf('u:bsc:2027-FALL');
export const APP_1 = uuidOf('app-1');
export const APP_2 = uuidOf('app-2');
export const ORD_1 = uuidOf('ord-1');
export const ITEM_1 = uuidOf('item-1');
export const BP_1 = uuidOf('bp-1');
export const TM_1 = uuidOf('tm-1');
export const FACTS: ApplicationFacts = {
  id: APP_1,
  applicantId: 'ap-1',
  orderId: ORD_1,
  orderItemId: ITEM_1,
  status: 'PAID_RESOLVING_REQ',
  programId: 'u:bsc',
  specId: 'spec-1',
  admissionSeason: '2027-FALL',
  snapshot: PROFILE,
  pricedProfileVersion: 3,
  pricedAt: new Date('2026-12-06T00:00:00Z'),
  createdAt: new Date('2026-12-06T00:00:00Z'),
};

/** The durable face of a facts fixture (what `loadHead` reads from the same row). */
export const headOf = (f: ApplicationFacts): BlueprintHead => ({
  applicationId: f.id,
  orderId: f.orderId,
  orderItemId: f.orderItemId,
  status: f.status,
  hasSnapshot: f.snapshot !== null,
  profileVersion: f.snapshot?.profile_version ?? null,
  pricedProfileVersion: f.pricedProfileVersion,
});

export type EnterAnswer =
  | { kind: 'CHOICE_PENDING'; itemId: Uuid }
  | { kind: 'ZERO_CASH'; itemId: Uuid }
  | { kind: 'ALREADY_ENTERED'; itemId: Uuid; zeroCash: boolean }
  | { kind: 'STALE'; reason: 'APP_NOT_RESOLVING' | 'ITEM_NOT_ACTIVE' | 'PROFILE_DRIFT' | 'SNAPSHOT_MISSING' }
  | { kind: 'NOT_FOUND' };

export interface BuildOptions {
  facts?: ApplicationFacts | null;
  rounds?: Array<{ refs: NodeRef[]; missing?: Array<NodeRef['layer']> }>;
  src?: BlueprintSources;
  siblings?: Partial<OrderSiblingState>;
  enter?: EnterAnswer[];
  tuning?: Partial<{ pollMs: number; stallAfterMs: number; maxRechecks: number }>;
  /** Answers of `loadSources` in order (the last repeats); default: the sources of the compile. */
  load?: Array<'CHANGED' | 'SOURCES'>;
  /** Answers of `applyEligible` / `markOpsReview` / `cancelConsolidatedNotice` (default: this run won each CAS). */
  apply?: Array<
    | { kind: 'APPLIED'; status: 'COLLECTING_DOCS' | 'READY_TO_SUBMIT' }
    | { kind: 'NOT_RESOLVING'; status: ApplicationStatusOrMissing }
  >;
  /** Facts the SECOND and later `loadFacts` calls return (a profile edit between two reads). */
  reload?: ApplicationFacts;
  opsMove?: OpsReviewMove;
  cancel?: ConsolidatedCancel;
  cache?: CachePort;
  /** `persistBlueprint` throws on its first call (a cache hit naming rows this database does not have: the foreign key). */
  persistFailsOnce?: boolean;
  /** The item's frozen baseline (default: matches the fixture; `null`: the item has none). */
  baseline?: MaterialBaseline | null;
  /** Which scripted round the next `resolveRefs` answers (default: an in-process counter). A crash IT keeps it outside the process: the Wiki outlives a crash. */
  roundCursor?: () => number;
}

export function build(opts: BuildOptions) {
  let clock = Date.parse('2026-12-06T00:00:00Z');
  const sleeps: number[] = [];
  const events: Array<Record<string, unknown>> = [];
  const notices: NoticeRequest[] = [];
  const calls = {
    loadSources: 0,
    requests: [] as string[],
    applied: 0,
    ops: 0,
    cancel: 0,
    schedule: 0,
    enter: 0,
    link: 0,
    loads: 0,
    linked: [] as string[],
    found: [] as number[],
    persisted: [] as number[],
    /** `[specId, originRuleId]` of every persist, in order. */
    persistIds: [] as Array<[string, string]>,
    coldEscalations: 0,
  };
  let round = 0;
  const nextRound = opts.roundCursor ?? ((): number => round++);
  const rounds = opts.rounds ?? [{ refs: REFS }];
  const wiki: BlueprintWikiPort = {
    resolveRefs: () => {
      const r = rounds[Math.min(nextRound(), rounds.length - 1)];
      return Promise.resolve({ refs: r?.refs ?? [], missing: r?.missing ?? [] });
    },
    loadSources: () => {
      const script = opts.load ?? ['SOURCES'];
      const answer = script[Math.min(calls.loadSources, script.length - 1)];
      calls.loadSources += 1;
      return Promise.resolve(
        answer === 'CHANGED'
          ? ('CHANGED' as const)
          : { sources: opts.src ?? sources(), specId: 'spec-1', originRuleId: 'rule-1' },
      );
    },
    requestVerify: (_facts, refs) => {
      calls.requests.push(...refs.map((r) => `${r.layer}:${r.nodeId}:${r.version}`));
      return Promise.resolve();
    },
  };
  const store: BlueprintStorePort = {
    loadHead: () => {
      calls.loads += 1;
      const facts =
        calls.loads > 1 && opts.reload !== undefined
          ? opts.reload
          : opts.facts === undefined
            ? FACTS
            : opts.facts;
      return Promise.resolve(facts === null ? null : headOf(facts));
    },
    loadFacts: () =>
      Promise.resolve(
        calls.loads > 1 && opts.reload !== undefined
          ? opts.reload
          : opts.facts === undefined
            ? FACTS
            : opts.facts,
      ),
    statusOf: () => Promise.resolve('PAID_RESOLVING_REQ'),
    findBlueprint: (_key, _hash, compilerVersion) => (
      calls.found.push(compilerVersion),
      Promise.resolve(null)
    ),
    persistBlueprint: (artifact, specId, originRuleId) => {
      calls.persistIds.push([specId, originRuleId]);
      if (opts.persistFailsOnce === true && calls.persistIds.length === 1)
        return Promise.reject(new Error('foreign key violation'));
      calls.persisted.push(artifact.compilerVersion);
      return Promise.resolve(BP_1);
    },
    applyEligible: () => {
      const script = opts.apply ?? [{ kind: 'APPLIED' as const, status: 'COLLECTING_DOCS' as const }];
      const answer = script[Math.min(calls.applied, script.length - 1)];
      calls.applied += 1;
      return Promise.resolve(answer ?? { kind: 'APPLIED' as const, status: 'COLLECTING_DOCS' as const });
    },
    linkBlueprint: (_id, blueprintId) => {
      calls.link += 1;
      calls.linked.push(blueprintId);
      return Promise.resolve();
    },
    recordIneligibleReasons: () => Promise.resolve(),
    markOpsReview: () => {
      calls.ops += 1;
      return Promise.resolve(opts.opsMove ?? { moved: true, status: 'OPS_REVIEW_REQ' });
    },
    scheduleColdEscalation: () => {
      calls.coldEscalations += 1;
      return Promise.resolve();
    },
    scheduleConsolidatedNotice: () => {
      calls.schedule += 1;
      return Promise.resolve();
    },
    cancelConsolidatedNotice: () => {
      calls.cancel += 1;
      return Promise.resolve(opts.cancel ?? ('CANCELLED' as const));
    },
    siblings: () =>
      Promise.resolve({
        total: 1,
        settled: 1,
        ready: [APP_1],
        consolidatedTimerFired: false,
        ...opts.siblings,
      }),
  };
  const facing = fakeFacing(opts.baseline === undefined ? MATCHING_BASELINE : opts.baseline);
  const queue = [...(opts.enter ?? [])];
  const notices_: NoticePort = {
    send: (r) => {
      notices.push(r);
      return Promise.resolve();
    },
  };
  const deps: BlueprintResolverDeps = {
    wiki,
    store,
    ineligibility: {
      enterScenarioA: () => {
        calls.enter += 1;
        return Promise.resolve(queue.shift() ?? { kind: 'NOT_FOUND' as const });
      },
    },
    notices: notices_,
    baselines: facing.baselines,
    events: facing.events,
    incidents: facing.incidents,
    ...(opts.cache === undefined ? {} : { cache: opts.cache, cacheEpoch: 'epoch-1' }),
    now: () => new Date(clock),
    log: (e) => events.push(e),
    tuning: {
      pollMs: 15_000,
      stallAfterMs: 30 * 60_000,
      maxReRequests: 2,
      consolidateAfterMs: 180_000,
      cacheTtlSeconds: 60,
      ...opts.tuning,
    },
  };
  const resolver = new BlueprintResolver(deps);
  const io: DurableIo = {
    step: (_n, fn, ..._durable) => fn(),
    sleep: (ms) => {
      sleeps.push(ms);
      clock += ms;
      return Promise.resolve();
    },
  };
  return { resolver, deps, io, sleeps, events, notices, calls, facing };
}

/** The frozen baseline of the default fixture: the same tuition and language as `sources()`, so nothing is material by default. */
export const MATCHING_BASELINE: MaterialBaseline = {
  tuitionAnnualEur: 4000,
  instructionLanguage: 'en',
  annualBudgetEur: 20_000,
  specVersion: 1,
};

/** In-memory ports commerce implements for WF-02: the frozen baseline, the head-resolution events and the ops incident sink. */
export function fakeFacing(baseline: MaterialBaseline | null = MATCHING_BASELINE) {
  const raised: Incident[] = [];
  const resolved: string[] = [];
  return {
    raised,
    resolved,
    baselines: { baselineOf: () => Promise.resolve(baseline) } satisfies MaterialBaselinePort,
    events: {
      headResolved: (id: string) => (resolved.push(id), Promise.resolve()),
    } satisfies ResolutionEventsPort,
    incidents: {
      raise: (i: Incident) => (raised.push(i), Promise.resolve()),
      raiseIn: (_tx: unknown, i: Incident) => (raised.push(i), Promise.resolve()),
      resolveIn: () => Promise.resolve(0),
      resolve: () => Promise.resolve(0),
    } satisfies IncidentSinkPort,
  };
}
