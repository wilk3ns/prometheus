import { describe, expect, it } from 'vitest';
import {
  ADMIN_ROLES,
  ApiError,
  LoopEscalateInput,
  LoopResolveInput,
  STEP_UP_ACTIONS,
} from '@prometheus/contracts';
import type { TxScope } from '@prometheus/db';
import {
  ADMIN_ROUTES,
  CAPABILITIES_WITHOUT_ROUTE_YET,
  CAPABILITY_CATALOGUE,
  FeedbackLoopService,
  LookingGlassService,
  ObservatoryService,
  PENDING_STEP_UP_CAPABILITIES,
  namedCapabilities,
  tableViolations,
  type AdminPrincipal,
  type AdminReadTx,
  type AdminTx,
  type AdminRouteDef,
  type FeedbackEventPort,
  type StepUpProof,
} from '../src/modules/admin/index.js';
import {
  FEEDBACK_SUBJECTS_BY_ROLE,
  LG_OVERVIEW_DISCLOSURE,
  OBS_CORE_DISCLOSURE,
  OBS_FINANCE_DISCLOSURE,
} from '../src/modules/admin/domain/disclosure.js';
import type {
  FeedbackAggregatePort,
  FeedbackCell,
  FeedbackStreamPort,
  ObservatoryReadPort,
} from '../src/modules/admin/app/intelligence-ports.js';
import { cleanAudit } from '../src/modules/admin/domain/audit.js';

const UUID = '0c7f2c9e-7e0e-4a38-9a3b-1b6b2a3c4d5e';
const tx = { scope: {} as TxScope } as unknown as AdminReadTx & AdminTx;
const principal = (role: (typeof ADMIN_ROLES)[number]): AdminPrincipal => ({
  adminId: UUID,
  role,
  sessionId: UUID,
  capabilities: new Set(),
});

/**
 * [T6-M-C3][P4 items 2 and 3][ENG-T6 section 6 M7/M8 and L183, Legal 5.5, docs/12; G7, G8][guardrails: k >= 5 for every role below SUPER_ADMIN and OPS_MANAGER, the L8 lock, the close-out
 * of the capability catalogue] the pure side of M7 and M8: the disclosure each role gets, the reader the service picks from it, the loop actions with their M-7 replay label, and the
 * pin that every capability now gates a route.
 */
describe('[T6-M-C3][M7][M8] the disclosure a role gets is fixed in code and total over the five roles', () => {
  it('every map names every role; S and O are FULL and nobody else is', () => {
    for (const map of [LG_OVERVIEW_DISCLOSURE, OBS_CORE_DISCLOSURE, OBS_FINANCE_DISCLOSURE]) {
      expect(Object.keys(map).sort()).toEqual([...ADMIN_ROLES].sort());
      for (const role of ADMIN_ROLES)
        expect(map[role] === 'FULL', role).toBe(role === 'SUPER_ADMIN' || role === 'OPS_MANAGER');
    }
    expect(Object.keys(FEEDBACK_SUBJECTS_BY_ROLE).sort()).toEqual([...ADMIN_ROLES].sort());
  });

  it('a Wiki editor who is granted a capability reads K5_NO_PII (RBAC IT 10); Finance reads K5 on the money views; Student Support never reads a money view with more than K5_NO_PII', () => {
    expect(LG_OVERVIEW_DISCLOSURE.WIKI_EDITOR).toBe('K5_NO_PII');
    expect(OBS_FINANCE_DISCLOSURE.WIKI_EDITOR).toBe('K5_NO_PII');
    expect(OBS_CORE_DISCLOSURE.WIKI_EDITOR).toBe('K5_NO_PII');
    expect(OBS_FINANCE_DISCLOSURE.FINANCE_ANALYST).toBe('K5');
    expect(OBS_FINANCE_DISCLOSURE.STUDENT_SUPPORT).toBe('K5_NO_PII');
    expect(LG_OVERVIEW_DISCLOSURE.STUDENT_SUPPORT).toBe('K5');
  });

  it('FEEDBACK_SUBJECT_BY_ROLE: S, O, F all; W Blueprint and Match only; SS all but PARENT_PAY', () => {
    expect(FEEDBACK_SUBJECTS_BY_ROLE.SUPER_ADMIN).toBe('ALL');
    expect(FEEDBACK_SUBJECTS_BY_ROLE.OPS_MANAGER).toBe('ALL');
    expect(FEEDBACK_SUBJECTS_BY_ROLE.FINANCE_ANALYST).toBe('ALL');
    expect(FEEDBACK_SUBJECTS_BY_ROLE.WIKI_EDITOR).toEqual(['BLUEPRINT', 'MATCH_RESULT']);
    const support = FEEDBACK_SUBJECTS_BY_ROLE.STUDENT_SUPPORT;
    expect(Array.isArray(support) && support.includes('PARENT_PAY')).toBe(false);
    expect(Array.isArray(support) && support.length).toBe(7);
  });
});

describe('[T6-M-C3][M7][M8] the table rows of the intelligence routes', () => {
  const row = (id: string): AdminRouteDef => ADMIN_ROUTES.find((r) => r.id === id) as AdminRouteDef;

  it('the ten rows exist with the capabilities, audits and disclosures the matrix states, and the table has no violation', () => {
    expect(tableViolations(ADMIN_ROUTES)).toEqual([]);
    const expected: Array<[string, string, string, string | undefined]> = [
      ['LG_OVERVIEW', 'GET /api/v1/admin/looking-glass/overview', 'LG_AGGREGATE_READ', 'FULL_ONLY'],
      ['LG_STREAM', 'GET /api/v1/admin/looking-glass/stream', 'LG_FULL_READ', 'ALWAYS'],
      ['LG_REPLAY', 'GET /api/v1/admin/looking-glass/events/:eventId/replay', 'LG_FULL_READ', 'ALWAYS'],
      ['LG_ESCALATE', 'POST /api/v1/admin/looking-glass/events/:eventId/escalate', 'LG_LOOP_WORK', undefined],
      [
        'LG_RESOLVE_LOOP',
        'POST /api/v1/admin/looking-glass/events/:eventId/resolve-loop',
        'LG_LOOP_WORK',
        undefined,
      ],
      [
        'FEEDBACK_COMMENT_REDACT',
        'POST /api/v1/admin/looking-glass/events/:eventId/redact-comment',
        'FEEDBACK_COMMENT_REDACT',
        undefined,
      ],
      ['OBS_OVERVIEW', 'GET /api/v1/admin/observatory/overview', 'OBS_CORE_READ', 'FULL_ONLY'],
      ['OBS_WATERFALL', 'GET /api/v1/admin/observatory/waterfall', 'OBS_CORE_READ', 'FULL_ONLY'],
      ['OBS_DUAL_BUYER', 'GET /api/v1/admin/observatory/dual-buyer', 'OBS_FINANCE_READ', 'FULL_ONLY'],
      ['OBS_KILLERS', 'GET /api/v1/admin/observatory/killers', 'OBS_CORE_READ', 'FULL_ONLY'],
    ];
    for (const [id, route, capability, audit] of expected) {
      const def = row(id);
      expect(`${def.method} ${def.path}`, id).toBe(route);
      expect(def.stepUp?.action ?? def.capability, id).toBe(capability);
      expect(def.readAudit, id).toBe(audit);
    }
  });

  it('the FULL rows (stream, replay) declare no disclosure and are audited on every call; every k-bound read declares a disclosure map; the redaction signs its event', () => {
    for (const id of ['LG_STREAM', 'LG_REPLAY']) {
      expect(row(id).disclosure, id).toBeUndefined();
      expect(row(id).readAudit, id).toBe('ALWAYS');
    }
    for (const id of ['LG_OVERVIEW', 'OBS_OVERVIEW', 'OBS_WATERFALL', 'OBS_DUAL_BUYER', 'OBS_KILLERS'])
      expect(row(id).disclosure, id).toBeDefined();
    expect(row('FEEDBACK_COMMENT_REDACT').stepUp?.targets).toEqual([{ field: 'event_id', param: 'eventId' }]);
    // the loop actions take strict bodies
    expect(LoopEscalateInput.safeParse({}).success).toBe(true);
    expect(LoopEscalateInput.safeParse({ note_code: 'X_Y_Z' }).success).toBe(false);
    expect(LoopResolveInput.safeParse({ note_code: 'HANDLED_BY_SUPPORT' }).success).toBe(true);
    for (const bad of [{}, { note_code: 'free text' }, { note_code: 'OK_CODE', extra: 1 }])
      expect(LoopResolveInput.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });

  it('CLOSE-OUT (item 3): CAPABILITIES_WITHOUT_ROUTE_YET is empty, PENDING_STEP_UP_CAPABILITIES is empty, and EVERY one of the 58 capabilities of the catalogue is named by a route of the table', () => {
    expect(CAPABILITIES_WITHOUT_ROUTE_YET).toEqual({});
    expect(PENDING_STEP_UP_CAPABILITIES).toEqual([]);
    expect(CAPABILITY_CATALOGUE).toHaveLength(58);
    const named = namedCapabilities(ADMIN_ROUTES);
    expect(CAPABILITY_CATALOGUE.map((c) => c.key).filter((k) => !named.has(k))).toEqual([]);
  });

  it('CONTROL (non-vacuous): without the M7 / M8 rows (the T7 experiments are M8 rows) the seven capabilities are unnamed again, so the empty list above would fail', () => {
    const without = ADMIN_ROUTES.filter((r) => !/^(LG_|OBS_|FEEDBACK_COMMENT_REDACT)/.test(r.id));
    const named = namedCapabilities(without);
    const unnamed = CAPABILITY_CATALOGUE.map((c) => c.key).filter((k) => !named.has(k));
    expect(unnamed.sort()).toEqual(
      [
        'EXPERIMENT_WORK',
        'FEEDBACK_COMMENT_REDACT',
        'LG_AGGREGATE_READ',
        'LG_FULL_READ',
        'LG_LOOP_WORK',
        'OBS_CORE_READ',
        'OBS_FINANCE_READ',
      ].sort(),
    );
  });

  it('the redaction payload is strict and its reason is bounded', () => {
    const p = STEP_UP_ACTIONS.FEEDBACK_COMMENT_REDACT.payload;
    expect(p.safeParse({ event_id: UUID, reason: 'a comment that names a person' }).success).toBe(true);
    expect(p.safeParse({ event_id: 'x', reason: 'abc' }).success).toBe(false);
    expect(p.safeParse({ event_id: UUID, reason: 'ab' }).success).toBe(false);
    expect(p.safeParse({ event_id: UUID, reason: 'abc', extra: 1 }).success).toBe(false);
  });
});

describe('[T6-M-C3][M7][M8] the service picks the reader from the disclosure, never from the request', () => {
  const cell: FeedbackCell = {
    day: '2026-12-01',
    subjectType: 'BLUEPRINT',
    surfaceCode: 'blueprint.card',
    suppressed: false,
    respondents: 7,
    upCount: 5,
    downCount: 1,
    neutralCount: 1,
  };
  const make = () => {
    const calls: string[] = [];
    const k5: FeedbackAggregatePort = {
      cells: (_tx, scope) => (
        calls.push(`k5:${JSON.stringify(scope.subjects)}`),
        Promise.resolve([
          {
            ...cell,
            suppressed: true,
            respondents: null,
            upCount: null,
            downCount: null,
            neutralCount: null,
          },
        ])
      ),
    };
    const full: FeedbackAggregatePort & FeedbackStreamPort = {
      cells: () => (calls.push('full'), Promise.resolve([cell])),
      stream: () => (calls.push('full-stream'), Promise.resolve([])),
      replay: () => (calls.push('full-replay'), Promise.resolve(undefined)),
    };
    return { calls, service: new LookingGlassService(k5, full) };
  };

  it('FULL reads the raw cells (k >= 1) and is audited; K5 and K5_NO_PII read the K5 reader with the role subject scope, and a suppressed cell has no measure', async () => {
    const full = make();
    const out = await full.service.overview(tx, principal('OPS_MANAGER'), 'FULL', {});
    expect(full.calls).toEqual(['full']);
    expect(out.result).toMatchObject({ disclosure: 'FULL', k_min: 1, window_days: 30 });
    expect(out.audit.action).toBe('LOOKING_GLASS_OVERVIEW_READ');
    expect(() => cleanAudit(out.audit)).not.toThrow();
    for (const disclosure of ['K5', 'K5_NO_PII'] as const) {
      const k5 = make();
      const res = await k5.service.overview(tx, principal('WIKI_EDITOR'), disclosure, { days: '7' });
      expect(k5.calls, disclosure).toEqual([`k5:${JSON.stringify(['BLUEPRINT', 'MATCH_RESULT'])}`]);
      expect(res.result).toMatchObject({ disclosure, k_min: 5, window_days: 7 });
      const cells = (res.result as { cells: Array<Record<string, unknown>> }).cells;
      expect(cells[0]).toMatchObject({ suppressed: true, respondents: null, up_count: null });
      // no applicant, application or free text anywhere in a K5 answer
      expect(JSON.stringify(res.result)).not.toMatch(/applicant|application|comment/);
    }
  });

  it('CONTROL: the choice is the disclosure alone: a FULL caller on the K5 reader would show the suppressed cell, so the two answers differ and the test above is not vacuous', async () => {
    const a = await make().service.overview(tx, principal('SUPER_ADMIN'), 'FULL', {});
    const b = await make().service.overview(tx, principal('SUPER_ADMIN'), 'K5', {});
    expect(JSON.stringify(a.result)).not.toBe(JSON.stringify(b.result));
  });

  it('a bad window or an unknown query key is a 400, and a replay of a non-UUID or unknown event is a 404', async () => {
    const { service } = make();
    for (const query of [{ days: '0' }, { days: '91' }, { days: 'x' }, { extra: '1' }])
      await expect(
        service.overview(tx, principal('OPS_MANAGER'), 'FULL', query),
        JSON.stringify(query),
      ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(service.replay(tx, 'not-a-uuid')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(service.replay(tx, UUID)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      service.stream(tx, { before_created_at: '2026-12-01T10:00:00.000001Z' }),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('the observatory: FULL reads the full reader and its audit target is a named view; any other disclosure reads K5 only', async () => {
    const seen: string[] = [];
    const reader = (name: string): ObservatoryReadPort => ({
      funnel: () => (seen.push(`${name}:funnel`), Promise.resolve([])),
      dualBuyer: () => (seen.push(`${name}:dual`), Promise.resolve([])),
    });
    const service = new ObservatoryService(reader('k5'), reader('full'));
    for (const view of ['overview', 'waterfall', 'dual-buyer', 'killers'] as const) {
      const f = await service.read(tx, view, 'FULL', {});
      const k = await service.read(tx, view, 'K5_NO_PII', {});
      expect(f.audit.targetId).toBe(`VIEW:observatory.${view}`);
      expect(() => cleanAudit(f.audit)).not.toThrow();
      expect(k.result).toMatchObject({ view, disclosure: 'K5_NO_PII', k_min: 5 });
    }
    expect(seen.filter((s) => s.startsWith('full:'))).toHaveLength(4);
    expect(seen.filter((s) => s.startsWith('k5:'))).toHaveLength(4);
  });
});

describe('[T6-M-C3][M7] the loop actions and the M-7 replay label', () => {
  const proof = { challengeSha256: 'a'.repeat(64) } as StepUpProof;
  const make = (
    state: Partial<{
      comment: 'NONE' | 'PRESENT' | 'REMOVED';
      loopResolved: boolean;
      exists: boolean;
      redactReturns: boolean;
      escalationOpen: boolean;
    }> = {},
  ) => {
    const s: {
      comment: 'NONE' | 'PRESENT' | 'REMOVED';
      loopResolved: boolean;
      exists: boolean;
      redactReturns: boolean;
      escalationOpen: boolean;
    } = {
      comment: 'PRESENT',
      loopResolved: false,
      exists: true,
      redactReturns: true,
      escalationOpen: false,
      ...state,
    };
    const raised: unknown[] = [];
    const events: FeedbackEventPort = {
      find: () =>
        Promise.resolve(
          s.exists
            ? {
                applicantId: UUID,
                subjectType: 'BLUEPRINT',
                loopResolved: s.loopResolved,
                comment: s.comment,
              }
            : undefined,
        ),
      resolveLoop: () => Promise.resolve(s.loopResolved ? 'ALREADY_RESOLVED' : 'RESOLVED'),
    };
    const service = new FeedbackLoopService(
      events,
      { redactComment: () => Promise.resolve(s.redactReturns) },
      {
        raise: () => Promise.resolve(),
        raiseIn: (_t, i) => (raised.push(i), Promise.resolve()),
        resolveIn: () => Promise.resolve(0),
        resolve: () => Promise.resolve(0),
      },
      { isOpenIn: () => Promise.resolve(s.escalationOpen) },
    );
    return { service, raised };
  };

  it('the first redaction is audited as FEEDBACK_COMMENT_REDACT; a second one (the function returned false) is audited as FEEDBACK_COMMENT_REDACT_REPLAY and says so in its before-state', async () => {
    const first = await make().service.redactComment(tx, principal('OPS_MANAGER'), proof, {
      event_id: UUID,
      reason: 'names a third party',
    });
    expect(first.result).toEqual({ event_id: UUID, redacted: true });
    expect(first.audit?.action).toBe('FEEDBACK_COMMENT_REDACT');
    const second = await make({ comment: 'REMOVED', redactReturns: false }).service.redactComment(
      tx,
      principal('OPS_MANAGER'),
      proof,
      { event_id: UUID, reason: 'names a third party' },
    );
    expect(second.result).toEqual({ event_id: UUID, redacted: false });
    expect(second.audit?.action).toBe('FEEDBACK_COMMENT_REDACT_REPLAY');
    for (const o of [first, second]) expect(() => cleanAudit(o.audit as never)).not.toThrow();
  });

  it('an event with no comment is 409 NO_COMMENT before the function runs; an unknown or malformed id is 404', async () => {
    await expect(
      make({ comment: 'NONE' }).service.redactComment(tx, principal('OPS_MANAGER'), proof, {
        event_id: UUID,
        reason: 'abc',
      }),
    ).rejects.toMatchObject({ code: 'STATE_CONFLICT', detail: 'NO_COMMENT' });
    await expect(
      make({ exists: false }).service.redactComment(tx, principal('OPS_MANAGER'), proof, {
        event_id: UUID,
        reason: 'abc',
      }),
    ).rejects.toBeInstanceOf(ApiError);
    await expect(
      make().service.resolveLoop(tx, principal('OPS_MANAGER'), 'nope', 'DONE_CODE'),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('[L-4] escalating an event whose escalation ticket is still open raises NO second ticket and is audited as LOOKING_GLASS_ESCALATE_REPLAY; the first escalation is LOOKING_GLASS_ESCALATE', async () => {
    const first = make();
    expect((await first.service.escalate(tx, UUID)).audit.action).toBe('LOOKING_GLASS_ESCALATE');
    expect(first.raised).toHaveLength(1);
    const again = make({ escalationOpen: true });
    const out = await again.service.escalate(tx, UUID);
    expect(out.audit.action).toBe('LOOKING_GLASS_ESCALATE_REPLAY');
    expect(again.raised).toHaveLength(0);
    expect(() => cleanAudit(out.audit)).not.toThrow();
  });

  it('escalate raises ONE P1 FEEDBACK_ESCALATION with ids and the closed subject only, in the caller transaction; a closed loop cannot be escalated; resolve-loop twice is a 409', async () => {
    const { service, raised } = make();
    const out = await service.escalate(tx, UUID);
    expect(out.result).toEqual({ event_id: UUID, escalated: true });
    expect(raised).toHaveLength(1);
    expect(raised[0]).toMatchObject({
      priority: 'P1',
      category: 'FEEDBACK_ESCALATION',
      applicantId: UUID,
      summary: { eventId: UUID, subjectType: 'BLUEPRINT' },
    });
    expect(JSON.stringify(raised[0])).not.toMatch(/comment/);
    await expect(make({ loopResolved: true }).service.escalate(tx, UUID)).rejects.toMatchObject({
      detail: 'LOOP_ALREADY_RESOLVED',
    });
    await expect(
      make({ loopResolved: true }).service.resolveLoop(tx, principal('OPS_MANAGER'), UUID, 'DONE_CODE'),
    ).rejects.toMatchObject({ code: 'STATE_CONFLICT' });
    const ok = await make().service.resolveLoop(tx, principal('OPS_MANAGER'), UUID, 'DONE_CODE');
    expect(ok.audit?.action).toBe('LOOKING_GLASS_LOOP_RESOLVE');
    expect(() => cleanAudit(ok.audit as never)).not.toThrow();
  });
});
