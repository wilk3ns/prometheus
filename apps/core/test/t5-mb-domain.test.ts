import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { renderCopy } from '@prometheus/copy';
import { canonicalJson, sha256Hex } from '@prometheus/kernel';
import type { MailTransportPort, OutboundMail } from '@prometheus/infra-ports';
import { MailDeliveryError } from '@prometheus/infra-ports';
import {
  BlueprintResolver,
  applicationTimerHandlers,
  compileBlueprint,
  checklistFor,
  extractDocuments,
  isSatisfiable,
  strictest,
  strictestOf,
  tightens,
  NoticeSender,
  type ApplicationFacts,
  type BlueprintSources,
  type BlueprintStorePort,
  type BlueprintWikiPort,
  type DurableIo,
  type NodeRef,
  type NoticePort,
  type NoticeRequest,
  type OrderSiblingState,
} from '../src/modules/apps/index.js';
import { documentSatisfies, type DocumentConstraints } from '../src/modules/apps/domain/constraints.js';
import { evaluateBlueprintEligibility } from '../src/modules/matching/index.js';
import {
  isZeroCash,
  scenarioAAlreadyEntered,
  scenarioAStaleReason,
} from '../src/modules/commerce/domain/scenario-a.js';
import { WORKFLOW_LANE } from '../src/modules/commerce/infra/commerce-runner.js';

/** [T5-G4][ENG-T5 4.1] constraints, deterministic compile, verdict, resolver decisions and notices, with a control for each. */

// ---- strictest common denominator ------------------------------------------------------------------------------
const constraintsArb: fc.Arbitrary<DocumentConstraints> = fc.record(
  {
    max_mb: fc.integer({ min: 1, max: 15 }),
    max_pages: fc.integer({ min: 1, max: 50 }),
    formats: fc.subarray(['PDF', 'JPEG', 'PNG'] as const),
    min_validity_months: fc.integer({ min: 0, max: 24 }),
    max_exam_age_months: fc.integer({ min: 1, max: 36 }),
    ascii_filenames_only: fc.boolean(),
    preserve_pades: fc.boolean(),
  },
  { requiredKeys: [] },
);
const canon = (c: DocumentConstraints): string => canonicalJson(JSON.parse(JSON.stringify(c)));

describe('[T5-G4][strictest] slot-group constraints fold to the strictest common denominator', () => {
  it('min(max_mb), min(max_pages), format intersection, max(min_validity), min(max_exam_age), OR of both booleans', () => {
    const merged = strictestOf([
      { max_mb: 5, max_pages: 10, formats: ['PDF', 'JPEG'], min_validity_months: 6, max_exam_age_months: 24 },
      {
        max_mb: 3,
        formats: ['PDF', 'PNG'],
        min_validity_months: 12,
        max_exam_age_months: 12,
        ascii_filenames_only: true,
      },
      { max_pages: 4, preserve_pades: true },
    ]);
    expect(merged).toEqual({
      max_mb: 3,
      max_pages: 4,
      formats: ['PDF'],
      min_validity_months: 12,
      max_exam_age_months: 12,
      ascii_filenames_only: true,
      preserve_pades: true,
    });
  });

  it('is commutative, associative and idempotent (order of sibling WF-02 runs never matters)', () => {
    fc.assert(
      fc.property(constraintsArb, constraintsArb, constraintsArb, (a, b, c) => {
        expect(canon(strictest(a, b))).toBe(canon(strictest(b, a)));
        expect(canon(strictest(strictest(a, b), c))).toBe(canon(strictest(a, strictest(b, c))));
        expect(canon(strictest(a, a))).toBe(canon(strictest(a, {})));
      }),
      { numRuns: 500 },
    );
  });

  it('never loosens: every merged limit is at least as strict as each input (control: a last-wins merge loosens)', () => {
    fc.assert(
      fc.property(constraintsArb, constraintsArb, (a, b) => {
        const m = strictest(a, b);
        for (const x of [a, b]) {
          if (x.max_mb !== undefined) expect(m.max_mb ?? Infinity).toBeLessThanOrEqual(x.max_mb);
          if (x.min_validity_months !== undefined)
            expect(m.min_validity_months ?? -1).toBeGreaterThanOrEqual(x.min_validity_months);
          if (x.ascii_filenames_only === true) expect(m.ascii_filenames_only).toBe(true);
          if (x.formats !== undefined) for (const f of m.formats ?? []) expect(x.formats).toContain(f);
        }
      }),
      { numRuns: 500 },
    );
    const lastWins = (a: DocumentConstraints, b: DocumentConstraints): DocumentConstraints => ({
      ...a,
      ...b,
    });
    expect(lastWins({ max_mb: 3 }, { max_mb: 5 }).max_mb).toBe(5); // the broken twin loosens
    expect(strictest({ max_mb: 3 }, { max_mb: 5 }).max_mb).toBe(3);
  });

  it('an empty format intersection stays empty and is reported unsatisfiable; tightening is detected', () => {
    const m = strictest({ formats: ['PDF'] }, { formats: ['JPEG'] });
    expect(m.formats).toEqual([]);
    expect(isSatisfiable(m)).toBe(false);
    expect(tightens({ max_mb: 5 }, { max_mb: 3 })).toBe(true);
    expect(tightens({ max_mb: 3 }, { max_mb: 5 })).toBe(false);
  });

  it('a validated document no longer qualifies once a new application tightens the limits', () => {
    const doc = { sizeBytes: 4 * 1_048_576, mime: 'application/pdf', pages: 3, expiresOn: undefined };
    expect(documentSatisfies(doc, { max_mb: 5 }, 0)).toBe(true);
    expect(documentSatisfies(doc, { max_mb: 3 }, 0)).toBe(false);
    expect(documentSatisfies(doc, { formats: ['JPEG'] }, 0)).toBe(false);
    expect(documentSatisfies(doc, { max_pages: 2 }, 0)).toBe(false);
    expect(documentSatisfies({ ...doc, pages: undefined }, { max_pages: 2 }, 0)).toBe(true); // unmeasured is not a violation
    const nextYear = Date.parse('2027-01-01');
    expect(documentSatisfies({ ...doc, expiresOn: '2027-04-01' }, { min_validity_months: 6 }, nextYear)).toBe(
      false,
    );
  });
});

// ---- deterministic compile -------------------------------------------------------------------------------------
const ref = (
  layer: NodeRef['layer'],
  nodeKey: string,
  version = 1,
  depth: NodeRef['depth'] = 'DEEP_VERIFIED',
): NodeRef => ({ layer, nodeKey, version, depth });
const REFS: NodeRef[] = [
  ref('COUNTRY', 'TR:2027-FALL'),
  ref('CITY', 'TR-X'),
  ref('ORIGIN_EQUIVALENCY', 'TR:AZ:GE:CIS_11YR_ATTESTAT:2027-FALL', 3),
  ref('UNIVERSITY', 'u'),
  ref('PROGRAM_SPEC', 'u:bsc:2027-FALL', 2),
];
const sources = (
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
    closeAt: '2027-07-15T21:59:00.000Z',
    qualifiedDocsDeadlineAt: null,
    minGpa100: null,
    acceptedPriorFields: { exact: ['STEM_QRUP_1'], adjacent: [] },
    schooling11yrOverride: null,
    requiredEntranceExams: [],
    programRequirements: {
      upload_caps: { max_mb: 10 },
      document_stages: {
        stage_2: [
          { code: 'TRANSCRIPT', mandatory: false },
          { code: 'bad code!', mandatory: true },
        ],
        stage_1: [
          { code: 'PASSPORT', mandatory: true, constraints: { max_mb: 5, formats: ['PDF'] } },
          { code: 'TRANSCRIPT', mandatory: true, constraints: { max_pages: 8 } },
          'not an object',
        ],
      },
    },
    ...over,
  },
});

describe('[T5-G4][M1] deterministic blueprint compile', () => {
  it('refuses to compile from a BASELINE or QUARANTINED node (control: all DEEP_VERIFIED compiles)', () => {
    expect(() => compileBlueprint(sources())).not.toThrow();
    for (const depth of ['BASELINE', 'QUARANTINED'] as const) {
      const refs = REFS.map((r, i) => (i === 4 ? { ...r, depth } : r));
      expect(() => compileBlueprint(sources(refs)), depth).toThrow(/refusing to compile/);
    }
  });

  it('wiki_versions_json / hash are canonical: key order never changes the hash, a version bump does', () => {
    const a = compileBlueprint(sources());
    const b = compileBlueprint(sources([...REFS].reverse()));
    expect(a.versionsHash).toBe(b.versionsHash);
    expect(a.versionsHash).toBe(sha256Hex(canonicalJson(a.versionsJson)));
    expect(a.versionsJson['PROGRAM_SPEC:u:bsc:2027-FALL']).toBe(2);
    const bumped = compileBlueprint(sources(REFS.map((r, i) => (i === 4 ? { ...r, version: 3 } : r))));
    expect(bumped.versionsHash).not.toBe(a.versionsHash);
    expect(a.compositeKey).toBe('2027-FALL:u:bsc:AZ:GE:CIS_11YR_ATTESTAT');
  });

  it('documents: well-formed codes only, one requirement per code (mandatory if any stage says so, strictest caps), upload_caps inherited', () => {
    const docs = extractDocuments(sources().spec.programRequirements);
    expect(docs.map((d) => d.requirement_code)).toEqual(['PASSPORT', 'TRANSCRIPT']);
    expect(docs[0]).toMatchObject({ is_mandatory: true, constraints: { max_mb: 5, formats: ['PDF'] } });
    expect(docs[1]).toMatchObject({ is_mandatory: true, constraints: { max_mb: 10, max_pages: 8 } });
  });

  it('a payload carries no personal data and is profile independent; consent forms join the checklist of a MINOR only', () => {
    const { payload } = compileBlueprint(sources());
    expect(JSON.stringify(payload)).not.toMatch(/dob|birth|full_name|@/i);
    expect(checklistFor(payload, false).map((c) => c.requirement_code)).toEqual(['PASSPORT', 'TRANSCRIPT']);
    const minor = checklistFor(payload, true);
    expect(minor.map((c) => c.requirement_code)).toEqual(['ORIGIN_FORM', 'PASSPORT', 'TRANSCRIPT']);
    expect(minor.find((c) => c.requirement_code === 'ORIGIN_FORM')?.is_mandatory).toBe(true);
    expect(payload.portal).toEqual({
      portal_url: 'https://portal.example/apply',
      sends_email_notifications: false,
    });
  });
});

// ---- verdict ---------------------------------------------------------------------------------------------------
describe('[T5-G4][M12] evaluateBlueprintEligibility', () => {
  const profile = {
    diploma_status: 'ISSUED',
    gpa_normalized_100: '85',
    prior_field_code: 'STEM_QRUP_1',
    target_degree: 'BACHELOR',
    exams: [] as Array<{ type: string; status: 'OBTAINED' | 'PLANNED' }>,
    is_minor: false,
  };
  const nodes = {
    degree_level: 'BACHELOR',
    app_window_close_at: '2027-07-15T21:59:00Z',
    min_gpa_100: null as number | null,
    accepted_prior_fields: { exact: ['STEM_QRUP_1'], adjacent: ['MATH'] },
    schooling_11yr_override: null,
    equivalency_policy: 'DIRECT' as 'DIRECT' | 'FOUNDATION_REQUIRED' | 'NOT_ELIGIBLE',
    required_entrance_exams: [] as Array<{
      code: string;
      mandatory: boolean;
      satisfied_by: string[];
      stage: 'PRE_ADMISSION' | 'POST_ADMISSION';
    }>,
  };
  const asOf = Date.parse('2026-12-06T00:00:00Z');

  it('ELIGIBLE, ELIGIBLE_WITH_CONDITIONS and INELIGIBLE with the rule codes the L1 engine uses', () => {
    expect(evaluateBlueprintEligibility(profile, nodes, asOf)).toEqual({
      verdict: 'ELIGIBLE',
      conditions: [],
    });
    expect(evaluateBlueprintEligibility({ ...profile, prior_field_code: 'MATH' }, nodes, asOf)).toEqual({
      verdict: 'ELIGIBLE_WITH_CONDITIONS',
      conditions: ['CURRICULUM_ECTS_CHECK'],
    });
    expect(
      evaluateBlueprintEligibility(profile, { ...nodes, equivalency_policy: 'FOUNDATION_REQUIRED' }, asOf),
    ).toMatchObject({ verdict: 'ELIGIBLE_WITH_CONDITIONS', conditions: ['FOUNDATION_OR_1YR_REQUIRED'] });
    const exams = [{ code: 'ENT', mandatory: true, satisfied_by: ['SAT'], stage: 'PRE_ADMISSION' as const }];
    expect(
      evaluateBlueprintEligibility(profile, { ...nodes, required_entrance_exams: exams }, asOf).verdict,
    ).toBe('ELIGIBLE_WITH_CONDITIONS');
    expect(
      evaluateBlueprintEligibility(
        { ...profile, exams: [{ type: 'SAT', status: 'OBTAINED' }] },
        { ...nodes, required_entrance_exams: exams },
        asOf,
      ).verdict,
    ).toBe('ELIGIBLE');
    expect(evaluateBlueprintEligibility(profile, { ...nodes, min_gpa_100: 95 }, asOf)).toEqual({
      verdict: 'INELIGIBLE',
      reasons: ['GPA_BELOW_MIN'],
    });
    // inside the 3-point stretch band
    expect(evaluateBlueprintEligibility(profile, { ...nodes, min_gpa_100: 87 }, asOf).verdict).toBe(
      'ELIGIBLE',
    );
    expect(
      evaluateBlueprintEligibility(
        { ...profile, prior_field_code: 'ART', target_degree: 'MASTER' },
        { ...nodes, equivalency_policy: 'NOT_ELIGIBLE' },
        asOf,
      ),
    ).toEqual({
      verdict: 'INELIGIBLE',
      reasons: ['DEGREE_MISMATCH', 'NOT_ELIGIBLE_EQUIVALENCY', 'PRIOR_FIELD_MISMATCH'],
    });
  });

  it('evaluates at the order time: the same window is TOO_CLOSE for a later clock only', () => {
    const close = { ...nodes, app_window_close_at: '2026-12-09T06:00:00Z' };
    expect(evaluateBlueprintEligibility(profile, close, Date.parse('2026-12-06T00:00:00Z')).verdict).toBe(
      'ELIGIBLE',
    );
    expect(evaluateBlueprintEligibility(profile, close, Date.parse('2026-12-06T12:00:00Z'))).toEqual({
      verdict: 'INELIGIBLE',
      reasons: ['DEADLINE_TOO_CLOSE'],
    });
  });

  it('the profile input has no date of birth (a snapshot cannot leak one into a verdict)', () => {
    expect(Object.keys(profile)).not.toContain('dob');
  });
});

// ---- Q1 / MEDIUM-1 pure parts ----------------------------------------------------------------------------------
describe('[T5-G4][TECH_CONSULT-11 Q1,MEDIUM-1] scenario A entry CAS: SNAPSHOT_MISSING, ALREADY_ENTERED, zero cash', () => {
  const facts = {
    appStatus: 'PAID_RESOLVING_REQ',
    appItemId: 'i',
    lockedItemId: 'i',
    itemStatus: 'ACTIVE',
    frozenProfileVersion: 3 as number | null,
    expectedProfileVersion: 3,
  };
  it('a missing frozen version is SNAPSHOT_MISSING, never PROFILE_DRIFT; a different one is PROFILE_DRIFT', () => {
    expect(scenarioAStaleReason({ ...facts, frozenProfileVersion: null })).toBe('SNAPSHOT_MISSING');
    expect(scenarioAStaleReason({ ...facts, frozenProfileVersion: 4 })).toBe('PROFILE_DRIFT');
    expect(scenarioAStaleReason(facts)).toBeUndefined();
  });
  it('ALREADY_ENTERED needs CANCELLED_INELIGIBLE + verdict INELIGIBLE + the same item', () => {
    const e = {
      appStatus: 'CANCELLED_INELIGIBLE',
      eligibilityVerdict: 'INELIGIBLE',
      appItemId: 'i',
      lockedItemId: 'i',
    };
    expect(scenarioAAlreadyEntered(e)).toBe(true);
    expect(scenarioAAlreadyEntered({ ...e, eligibilityVerdict: null })).toBe(false);
    expect(scenarioAAlreadyEntered({ ...e, appStatus: 'SWAPPED_CLOSED' })).toBe(false);
    expect(scenarioAAlreadyEntered({ ...e, lockedItemId: 'x' })).toBe(false);
  });
  it('zero cash is E - Pb <= 0 and independent of the item status', () => {
    expect(isZeroCash(7200n, 7200n)).toBe(true);
    expect(isZeroCash(7200n, 7199n)).toBe(false);
    expect(isZeroCash(100n, 150n)).toBe(true);
  });
});

describe('[T5-G4][TECH_CONSULT-11 Q2] the workflow lane is its own gate', () => {
  it('2 permits, queue 64, 3000 ms', () => {
    expect(WORKFLOW_LANE).toEqual({ permits: 2, maxQueue: 64, queueTimeoutMs: 3000 });
  });
});

// ---- resolver decisions with an inline durable runner ----------------------------------------------------------
const PROFILE = {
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
const FACTS: ApplicationFacts = {
  id: 'app-1',
  applicantId: 'ap-1',
  orderId: 'ord-1',
  orderItemId: 'item-1',
  status: 'PAID_RESOLVING_REQ',
  programId: 'u:bsc',
  specId: 'spec-1',
  admissionSeason: '2027-FALL',
  snapshot: PROFILE,
  pricedProfileVersion: 3,
  orderCreatedAt: new Date('2026-12-06T00:00:00Z'),
};

type EnterAnswer =
  | { kind: 'CHOICE_PENDING'; itemId: string }
  | { kind: 'ZERO_CASH'; itemId: string }
  | { kind: 'ALREADY_ENTERED'; itemId: string; zeroCash: boolean }
  | { kind: 'STALE'; reason: 'APP_NOT_RESOLVING' | 'ITEM_NOT_ACTIVE' | 'PROFILE_DRIFT' | 'SNAPSHOT_MISSING' }
  | { kind: 'NOT_FOUND' };

interface BuildOptions {
  facts?: ApplicationFacts | null;
  rounds?: Array<{ refs: NodeRef[]; missing?: Array<NodeRef['layer']> }>;
  src?: BlueprintSources;
  siblings?: Partial<OrderSiblingState>;
  enter?: EnterAnswer[];
  tuning?: Partial<{ pollMs: number; stallAfterMs: number }>;
}

function build(opts: BuildOptions) {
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
  };
  let round = 0;
  const rounds = opts.rounds ?? [{ refs: REFS }];
  const wiki: BlueprintWikiPort = {
    resolveRefs: () => {
      const r = rounds[Math.min(round, rounds.length - 1)];
      round += 1;
      return Promise.resolve({ refs: r?.refs ?? [], missing: r?.missing ?? [] });
    },
    loadSources: () => {
      calls.loadSources += 1;
      return Promise.resolve({ sources: opts.src ?? sources(), specId: 'spec-1', originRuleId: 'rule-1' });
    },
    requestVerify: (refs) => {
      calls.requests.push(...refs.map((r) => `${r.layer}:${r.nodeKey}:${r.version}`));
      return Promise.resolve();
    },
  };
  const store: BlueprintStorePort = {
    loadFacts: () => Promise.resolve(opts.facts === undefined ? FACTS : opts.facts),
    findBlueprint: () => Promise.resolve(null),
    persistBlueprint: () => Promise.resolve('bp-1'),
    applyEligible: () => {
      calls.applied += 1;
      return Promise.resolve({ kind: 'APPLIED' as const, status: 'COLLECTING_DOCS' as const });
    },
    linkBlueprint: () => {
      calls.link += 1;
      return Promise.resolve();
    },
    recordIneligibleReasons: () => Promise.resolve(),
    markOpsReview: () => {
      calls.ops += 1;
      return Promise.resolve(true);
    },
    scheduleConsolidatedNotice: () => {
      calls.schedule += 1;
      return Promise.resolve();
    },
    cancelConsolidatedNotice: () => {
      calls.cancel += 1;
      return Promise.resolve();
    },
    siblings: () =>
      Promise.resolve({
        total: 1,
        settled: 1,
        ready: ['app-1'],
        consolidatedTimerFired: false,
        ...opts.siblings,
      }),
  };
  const queue = [...(opts.enter ?? [])];
  const notices_: NoticePort = {
    send: (r) => {
      notices.push(r);
      return Promise.resolve();
    },
  };
  const resolver = new BlueprintResolver({
    wiki,
    store,
    ineligibility: {
      enterScenarioA: () => {
        calls.enter += 1;
        return Promise.resolve(queue.shift() ?? { kind: 'NOT_FOUND' as const });
      },
    },
    notices: notices_,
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
  });
  const io: DurableIo = {
    step: (_n, fn) => fn(),
    sleep: (ms) => {
      sleeps.push(ms);
      clock += ms;
      return Promise.resolve();
    },
  };
  return { resolver, io, sleeps, events, notices, calls };
}

describe('[T5-G4][H4,M1] the WF-02 wait loop never compiles from BASELINE', () => {
  const baseline = REFS.map((r, i) => (i === 4 ? { ...r, depth: 'BASELINE' as const } : r));

  it('asks the inbox ONCE per node version, arms the 3-minute timer, polls every 15 s, stalls at 30 minutes (P1) and never compiles', async () => {
    const t = build({ rounds: [{ refs: baseline }] });
    expect(await t.resolver.resolve(t.io, 'app-1')).toBe('OPS_STALLED');
    expect(t.calls.requests).toEqual(['PROGRAM_SPEC:u:bsc:2027-FALL:2']);
    expect(t.calls.schedule).toBeGreaterThan(1); // idempotent re-arm, dedupe key per order
    expect(t.calls.loadSources).toBe(0);
    expect(t.calls.applied).toBe(0);
    expect(t.sleeps.every((ms) => ms <= 15_000)).toBe(true);
    expect(t.sleeps.reduce((a, b) => a + b, 0)).toBe(30 * 60_000);
    expect(t.events.filter((e) => e['event'] === 'WIKI_VERIFY_STALLED')).toHaveLength(1);
    expect(t.calls.ops).toBe(1);
  });

  it('re-requests a node that moved to a newer BASELINE version, at most twice (3 versions in all)', async () => {
    const at = (v: number) => ({
      refs: REFS.map((r, i) => (i === 4 ? { ...r, depth: 'BASELINE' as const, version: v } : r)),
    });
    const t = build({ rounds: [at(1), at(1), at(2), at(3), at(4), at(4)], tuning: { stallAfterMs: 60_000 } });
    await t.resolver.resolve(t.io, 'app-1');
    expect(t.calls.requests).toEqual([
      'PROGRAM_SPEC:u:bsc:2027-FALL:1',
      'PROGRAM_SPEC:u:bsc:2027-FALL:2',
      'PROGRAM_SPEC:u:bsc:2027-FALL:3',
    ]);
  });

  it('compiles only when every node is DEEP_VERIFIED (control for the loop): the same inputs, promoted, compile and apply once', async () => {
    const t = build({ rounds: [{ refs: baseline }, { refs: REFS }] });
    expect(await t.resolver.resolve(t.io, 'app-1')).toBe('COLLECTING_DOCS');
    expect(t.calls.loadSources).toBe(1);
    expect(t.calls.applied).toBe(1);
  });

  it('QUARANTINED -> OPS_REVIEW_REQ with one P1, no request, no compile; a missing required node likewise (P1 BLUEPRINT_NODE_MISSING)', async () => {
    const q = build({
      rounds: [{ refs: REFS.map((r, i) => (i === 3 ? { ...r, depth: 'QUARANTINED' as const } : r)) }],
    });
    expect(await q.resolver.resolve(q.io, 'app-1')).toBe('OPS_QUARANTINED');
    expect(q.events.filter((e) => e['event'] === 'WIKI_QUARANTINE_BLUEPRINT_BLOCKED')).toHaveLength(1);
    expect(q.events[0]).toMatchObject({ applicationId: 'app-1', layer: 'UNIVERSITY', nodeKey: 'u' });
    expect(q.calls.requests).toEqual([]);
    expect(q.calls.loadSources).toBe(0);
    const m = build({ rounds: [{ refs: REFS.slice(0, 3), missing: ['UNIVERSITY'] }] });
    expect(await m.resolver.resolve(m.io, 'app-1')).toBe('OPS_NODE_MISSING');
    expect(m.events.filter((e) => e['event'] === 'BLUEPRINT_NODE_MISSING')).toHaveLength(1);
  });
});

describe('[T5-G4][M1] consolidated unlock notice', () => {
  it('the last sibling to settle sends ONE notice for the ready applications and cancels the timer; an unsettled sibling waits', async () => {
    const done = build({ siblings: { total: 3, settled: 3, ready: ['a', 'b'] } });
    await done.resolver.resolve(done.io, 'app-1');
    expect(done.notices).toEqual([
      { kind: 'CHECKLIST_READY', dedupeKey: 'notice:blueprint:ord-1', applicationIds: ['a', 'b'] },
    ]);
    expect(done.calls.cancel).toBe(1);
    const waiting = build({ siblings: { total: 3, settled: 2, ready: ['a'] } });
    await waiting.resolver.resolve(waiting.io, 'app-1');
    expect(waiting.notices).toEqual([]);
    expect(waiting.calls.cancel).toBe(0);
  });

  it('after the timer fired, a late application is told on its own (notice:blueprint:{application_id}); a non-ready one is not', async () => {
    const late = build({ siblings: { consolidatedTimerFired: true } });
    await late.resolver.resolve(late.io, 'app-1');
    expect(late.notices).toEqual([
      { kind: 'CHECKLIST_READY', dedupeKey: 'notice:blueprint:app-1', applicationIds: ['app-1'] },
    ]);
    const ops = build({
      siblings: { consolidatedTimerFired: true },
      rounds: [{ refs: REFS.map((r, i) => (i === 3 ? { ...r, depth: 'QUARANTINED' as const } : r)) }],
    });
    await ops.resolver.resolve(ops.io, 'app-1');
    expect(ops.notices).toEqual([]);
  });
});

describe('[T5-G4][TECH_CONSULT-11 Q3,Q5,MEDIUM-1] per-reason handling of the Scenario A port answer', () => {
  const ineligible = sources(REFS, { minGpa100: 95 });
  const run = (enter: EnterAnswer[], over: Partial<BuildOptions> = {}) => {
    const t = build({ src: ineligible, enter, ...over });
    return { t, outcome: t.resolver.resolve(t.io, 'app-1') };
  };

  it.each<[EnterAnswer, string, number, number]>([
    [{ kind: 'STALE', reason: 'APP_NOT_RESOLVING' }, 'NOT_RESOLVING', 0, 0],
    [{ kind: 'STALE', reason: 'ITEM_NOT_ACTIVE' }, 'OPS_ITEM_NOT_ACTIVE', 1, 1],
    [{ kind: 'STALE', reason: 'SNAPSHOT_MISSING' }, 'OPS_SNAPSHOT_MISSING', 1, 1],
    [{ kind: 'NOT_FOUND' }, 'NOT_FOUND', 0, 1],
  ])('%j -> %s, one port call, %i ops-review CAS, %i alert', async (answer, outcome, ops, alerts) => {
    const { t, outcome: result } = run([answer]);
    expect(await result).toBe(outcome);
    expect(t.calls.enter).toBe(1);
    expect(t.calls.ops).toBe(ops);
    expect(t.events.filter((e) => e['severity'] === 'P1' || e['severity'] === 'P2')).toHaveLength(alerts);
  });

  it('PROFILE_DRIFT: re-reads the snapshot, calls the port a second time, then OPS_REVIEW_REQ + P1 (at most 2 calls)', async () => {
    const { t, outcome } = run([
      { kind: 'STALE', reason: 'PROFILE_DRIFT' },
      { kind: 'STALE', reason: 'PROFILE_DRIFT' },
    ]);
    expect(await outcome).toBe('OPS_PROFILE_DRIFT');
    expect(t.calls.enter).toBe(2);
    expect(t.events.filter((e) => e['event'] === 'BLUEPRINT_PROFILE_DRIFT_INELIGIBLE')).toHaveLength(1);
    expect(t.calls.ops).toBe(1);
  });

  it('CHOICE_PENDING and a replayed ALREADY_ENTERED (choice still open) send no mail; the reminder timer lives in the commerce commit', async () => {
    const a = run([{ kind: 'CHOICE_PENDING', itemId: 'item-1' }]);
    expect(await a.outcome).toBe('INELIGIBLE_CHOICE_PENDING');
    const b = run([{ kind: 'ALREADY_ENTERED', itemId: 'item-1', zeroCash: false }]);
    expect(await b.outcome).toBe('INELIGIBLE_CHOICE_PENDING');
    expect(a.t.notices.filter((n) => n.kind === 'SCENARIO_A_GENERIC')).toEqual([]);
    expect(b.t.notices.filter((n) => n.kind === 'SCENARIO_A_GENERIC')).toEqual([]);
  });

  it('ZERO_CASH, and a replay of it (ALREADY_ENTERED zeroCash), request the same single generic notice key', async () => {
    const answers: EnterAnswer[] = [
      { kind: 'ZERO_CASH', itemId: 'item-1' },
      { kind: 'ALREADY_ENTERED', itemId: 'item-1', zeroCash: true },
    ];
    for (const answer of answers) {
      const { t, outcome } = run([answer]);
      expect(await outcome).toBe('INELIGIBLE_ZERO_CASH');
      expect(t.notices.filter((n) => n.kind === 'SCENARIO_A_GENERIC')).toEqual([
        { kind: 'SCENARIO_A_GENERIC', dedupeKey: 'notice:scenario-a:item-1', orderItemId: 'item-1' },
      ]);
    }
  });

  it('a snapshot-less application never reaches the compile: OPS_REVIEW_REQ + one BLUEPRINT_SNAPSHOT_MISSING', async () => {
    const t = build({ facts: { ...FACTS, snapshot: null } });
    expect(await t.resolver.resolve(t.io, 'app-1')).toBe('OPS_SNAPSHOT_MISSING');
    expect(t.events).toEqual([
      { event: 'BLUEPRINT_SNAPSHOT_MISSING', severity: 'P1', applicationId: 'app-1' },
    ]);
    expect(t.calls.loadSources).toBe(0);
  });

  it('an application that already left PAID_RESOLVING_REQ, or does not exist, is terminated without a write', async () => {
    const done = build({ facts: { ...FACTS, status: 'COLLECTING_DOCS' } });
    expect(await done.resolver.resolve(done.io, 'app-1')).toBe('NOT_RESOLVING');
    expect(done.calls.ops + done.calls.applied).toBe(0);
    const gone = build({ facts: null });
    expect(await gone.resolver.resolve(gone.io, 'app-1')).toBe('NOT_FOUND');
    expect(gone.events[0]).toMatchObject({ event: 'BLUEPRINT_APPLICATION_NOT_FOUND', severity: 'P2' });
  });
});

// ---- notices (WF-07 sender) ------------------------------------------------------------------------------------
describe('[T5-G4][M3] WF-07 notices render VERBATIM COPY-U1 through the existing mail port', () => {
  const sent: OutboundMail[] = [];
  let fail: 'NONE' | 'TRANSIENT' | 'PERMANENT' = 'NONE';
  const mail: MailTransportPort = {
    send: (m) => {
      if (fail === 'TRANSIENT') return Promise.reject(new MailDeliveryError('down'));
      if (fail === 'PERMANENT') return Promise.reject(new MailDeliveryError('bounce', { permanent: true }));
      sent.push(m);
      return Promise.resolve();
    },
  };
  const events: Array<Record<string, unknown>> = [];
  const sender = new NoticeSender(
    {
      checklistReady: (ids) =>
        Promise.resolve(
          ids.length === 0
            ? null
            : {
                recipient: { email: 'a@example.test', language: 'ru' as const },
                universityNames: ['Uni <A>', 'Uni B'],
              },
        ),
      scenarioA: (id) =>
        Promise.resolve(
          id === 'gone'
            ? null
            : {
                recipient: { email: 'a@example.test', language: 'en' as const },
                universityName: 'Uni',
                reasons: ['GPA_BELOW_MIN'],
                choicePending: id !== 'settled',
              },
        ),
    },
    mail,
    'https://app.example.test',
    (e) => events.push(e),
  );

  it('msg.checklist_ready: the verbatim string in the applicant language, values HTML-escaped, idempotency key = dedupe key', async () => {
    sent.length = 0;
    expect(
      await sender.send({ kind: 'CHECKLIST_READY', dedupeKey: 'notice:blueprint:o', applicationIds: ['a'] }),
    ).toBe('SENT');
    const expected = renderCopy(
      'ru',
      'msg.checklist_ready',
      { university_name: 'Uni <A>, Uni B', vault_url: 'https://app.example.test/applications' },
      { escape: 'html' },
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      to: 'a@example.test',
      language: 'ru',
      html: expected,
      idempotencyKey: 'notice:blueprint:o',
    });
    expect(sent[0]?.html).toContain('Uni &lt;A&gt;');
  });

  it('scenario_a.title / scenario_a.body for the reminder and the generic notice; a settled choice sends no reminder', async () => {
    sent.length = 0;
    expect(await sender.send({ kind: 'SCENARIO_A_REMINDER', dedupeKey: 'wf07:i:t', orderItemId: 'i' })).toBe(
      'SENT',
    );
    expect(sent[0]?.subject).toBe(
      renderCopy('en', 'scenario_a.title', { university_name: 'Uni' }, { escape: 'none' }),
    );
    expect(sent[0]?.html).toContain(
      renderCopy('en', 'scenario_a.body', { reason: 'GPA_BELOW_MIN' }, { escape: 'html' }),
    );
    expect(
      await sender.send({ kind: 'SCENARIO_A_REMINDER', dedupeKey: 'wf07:s:t', orderItemId: 'settled' }),
    ).toBe('SKIPPED_NOT_PENDING');
    expect(
      await sender.send({
        kind: 'SCENARIO_A_GENERIC',
        dedupeKey: 'notice:scenario-a:settled',
        orderItemId: 'settled',
      }),
    ).toBe('SENT');
    expect(
      await sender.send({ kind: 'SCENARIO_A_REMINDER', dedupeKey: 'wf07:g:t', orderItemId: 'gone' }),
    ).toBe('SKIPPED_NO_RECIPIENT');
  });

  it('a transient mail failure is rethrown (the durable step retries); a permanent bounce is dropped with a P1', async () => {
    fail = 'TRANSIENT';
    await expect(
      sender.send({ kind: 'SCENARIO_A_GENERIC', dedupeKey: 'k', orderItemId: 'i' }),
    ).rejects.toBeInstanceOf(MailDeliveryError);
    fail = 'PERMANENT';
    expect(await sender.send({ kind: 'SCENARIO_A_GENERIC', dedupeKey: 'k', orderItemId: 'i' })).toBe(
      'BOUNCED',
    );
    expect(events).toEqual([{ event: 'NOTICE_MAIL_BOUNCED', severity: 'P1', idempotencyKey: 'k' }]);
    fail = 'NONE';
  });
});

describe('[T5-G4][WF-21] application timer handlers', () => {
  const sent: NoticeRequest[] = [];
  const logs: Array<Record<string, unknown>> = [];
  const handlers = applicationTimerHandlers({
    store: {
      siblings: () => Promise.resolve({ total: 2, settled: 1, ready: ['a'], consolidatedTimerFired: false }),
    },
    notices: {
      send: (r) => {
        sent.push(r);
        return Promise.resolve();
      },
    },
    log: (e) => logs.push(e),
  });
  const timer = (kind: string, targetId: string) =>
    ({
      id: 'tm-1',
      kind,
      dedupeKey: 'k',
      targetId,
      payload: {},
      runAt: new Date('2027-01-01T00:00:00Z'),
      attempts: 0,
    }) as never;

  it('the 3-minute mark sends one notice for the ready applications; the 48 h timer starts wf07:{item}:{timer}; deadlines only log', async () => {
    await handlers.BLUEPRINT_CONSOLIDATE_3M?.(timer('BLUEPRINT_CONSOLIDATE_3M', 'ord-1'));
    await handlers.SCENARIO_A_REMINDER_48H?.(timer('SCENARIO_A_REMINDER_48H', 'item-1'));
    for (const k of ['DEADLINE_14D', 'DEADLINE_72H', 'APP_DEADLINE'] as const)
      await handlers[k]?.(timer(k, 'app-1'));
    expect(sent).toEqual([
      { kind: 'CHECKLIST_READY', dedupeKey: 'notice:blueprint:ord-1', applicationIds: ['a'] },
      { kind: 'SCENARIO_A_REMINDER', dedupeKey: 'wf07:item-1:tm-1', orderItemId: 'item-1' },
    ]);
    expect(logs.map((l) => l['event'])).toEqual([
      'APPLICATION_DEADLINE_14D_DUE',
      'APPLICATION_DEADLINE_72H_DUE',
      'APPLICATION_DEADLINE_REACHED',
    ]);
  });
});
