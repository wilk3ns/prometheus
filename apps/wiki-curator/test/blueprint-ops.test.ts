import { describe, expect, it } from 'vitest';
import type { WikiLayer } from '@prometheus/contracts';
import type { GateFailure } from '../src/curator/publish-gate.js';
import { quarantineReasonCode } from '../src/curator/quarantine-reason.js';
import { verifyWorkflowId } from '../src/curator/workflows.js';
import type { NodeTarget } from '../src/curator/pipeline.js';
import {
  revalidateQuarantined,
  validateRevalidateRequest,
  type RevalidateDeps,
} from '../src/ops/revalidate-quarantined.js';
import {
  VerifyRequestServer,
  type VerifyRequestRow,
  type VerifyServerDeps,
  type VerifyStartOutcome,
} from '../src/ops/verify-requests.js';

/** [T5-M-B][ENG-T5 4.2][TECH_CONSULT-9 H4] reason codes, the verification inbox server and the revalidation CLI (pure parts, fakes). */
const err = (code: string) => ({ code, path: 'p', detail: 'd' }) as never;

describe('[T5-M-B] quarantine reason code: a fixed priority over validator errors, lock conflicts and gate failures', () => {
  const none = { errors: [], lockConflicts: [], gateFailures: [] as GateFailure[] };
  it('maps each failure to its stored code', () => {
    expect(quarantineReasonCode({ ...none, lockConflicts: [{ path: 'x', pinned: 1, proposed: 2 }] })).toBe(
      'LOCK_CONFLICT',
    );
    expect(quarantineReasonCode({ ...none, errors: [err('VALUE_NOT_ENTAILED')] })).toBe('ENTAILMENT_FAILED');
    for (const c of ['QUOTE_NOT_FOUND', 'QUOTE_TOO_SHORT', 'REQUIRED_PATH_UNCITED', 'NO_CITATIONS'])
      expect(quarantineReasonCode({ ...none, errors: [err(c)] }), c).toBe('QUOTE_MISSING');
    expect(quarantineReasonCode({ ...none, gateFailures: ['DISCREPANCIES'] })).toBe('VERIFIER_DISCREPANCY');
    expect(quarantineReasonCode({ ...none, gateFailures: ['SCORE_BELOW_THRESHOLD'] })).toBe(
      'SCORE_BELOW_THRESHOLD',
    );
    expect(quarantineReasonCode({ ...none, errors: [err('DATE_WINDOW_INVERTED')] })).toBe('OTHER');
    expect(quarantineReasonCode(none)).toBe('OTHER');
  });
  it('priority: a lock conflict beats entailment beats a missing quote beats the verifier', () => {
    const all = {
      errors: [err('VALUE_NOT_ENTAILED'), err('QUOTE_NOT_FOUND')],
      lockConflicts: [{ path: 'x', pinned: 1, proposed: 2 }],
      gateFailures: ['DISCREPANCIES'] as GateFailure[],
    };
    expect(quarantineReasonCode(all)).toBe('LOCK_CONFLICT');
    expect(quarantineReasonCode({ ...all, lockConflicts: [] })).toBe('ENTAILMENT_FAILED');
    expect(quarantineReasonCode({ ...all, lockConflicts: [], errors: [err('QUOTE_NOT_FOUND')] })).toBe(
      'QUOTE_MISSING',
    );
    expect(quarantineReasonCode({ ...all, lockConflicts: [], errors: [] })).toBe('VERIFIER_DISCREPANCY');
  });
});

describe('[T5-M-B] workflow ids: a revalidation is never the same run as the automatic verification', () => {
  const target: NodeTarget = {
    layer: 'PROGRAM_SPEC',
    nodeKey: 'u:bsc:2027-FALL',
    season: '2027-FALL',
    targetKey: 'u:bsc:2027-FALL',
    countryIso2: 'PL',
  };
  it('wiki-verify:{layer}:{node}:{season}:{version} vs wiki-revalidate:...', () => {
    expect(verifyWorkflowId(target, 3)).toBe('wiki-verify:PROGRAM_SPEC:u:bsc:2027-FALL:2027-FALL:3');
    const reval = (receiptRevisionId: string): NodeTarget => ({
      ...target,
      revalidation: { actor: 'ops-admin', receiptRevisionId },
    });
    expect(verifyWorkflowId(reval('rev-1'), 3)).toBe(
      'wiki-revalidate:PROGRAM_SPEC:u:bsc:2027-FALL:2027-FALL:3:rev-1',
    );
  });

  it('[MEDIUM-6] two revalidations of one node version have different ids (each HUMAN receipt is its own run); the same receipt joins', () => {
    const reval = (id: string): NodeTarget => ({
      ...target,
      revalidation: { actor: 'ops-admin', receiptRevisionId: id },
    });
    expect(verifyWorkflowId(reval('rev-1'), 3)).not.toBe(verifyWorkflowId(reval('rev-2'), 3));
    expect(verifyWorkflowId(reval('rev-1'), 3)).toBe(verifyWorkflowId(reval('rev-1'), 3));
    // control: the automatic verification stays version-keyed (single-flight per node version, no receipt)
    expect(verifyWorkflowId(target, 3)).toBe(verifyWorkflowId({ ...target }, 3));
  });
});

/** A keyset-aware in-memory inbox (the Kysely source's contract): rows strictly after the cursor, in list order. */
const STARTED = { outcome: 'STARTED' } as const;
const pagedSource = (rows: readonly VerifyRequestRow[]) => ({
  page: (after: Pick<VerifyRequestRow, 'layer' | 'nodeKey' | 'expectedVersion'> | null, limit: number) => {
    const from =
      after === null
        ? 0
        : rows.findIndex(
            (r) =>
              r.layer === after.layer &&
              r.nodeKey === after.nodeKey &&
              r.expectedVersion === after.expectedVersion,
          ) + 1;
    return Promise.resolve(rows.slice(from, from + limit));
  },
});

describe('[T5-M-B] VerifyRequestServer', () => {
  const row = (
    nodeKey: string,
    expectedVersion: number,
    layer: WikiLayer = 'PROGRAM_SPEC',
  ): VerifyRequestRow => ({
    layer,
    nodeKey,
    season: '2027-FALL',
    expectedVersion,
    requestedAt: new Date(),
  });
  const node = (depth: 'BASELINE' | 'DEEP_VERIFIED' | 'QUARANTINED', version: number) => ({ depth, version });
  const build = (
    rows: VerifyRequestRow[],
    nodes: Record<string, ReturnType<typeof node> | undefined>,
    targets: Record<string, string>,
  ) => {
    const started: Array<[NodeTarget, number]> = [];
    const events: Array<Record<string, unknown>> = [];
    const deps: VerifyServerDeps = {
      source: pagedSource(rows),
      layers: { findNode: ((_l: string, k: string) => Promise.resolve(nodes[k])) as never },
      targets: {
        findTargetByKey: (k) =>
          Promise.resolve(
            targets[k] === undefined ? undefined : ({ targetKey: k, countryIso2: targets[k] } as never),
          ),
      },
      start: (t, v) => {
        started.push([t, v]);
        return Promise.resolve(STARTED);
      },
      log: (e) => events.push(e),
    };
    return { server: new VerifyRequestServer(deps), started, events };
  };

  it('starts WF-03 only for a node still BASELINE at the requested version, with the target bound to the node key', async () => {
    const t = build(
      [row('a', 2), row('b', 1), row('c', 1), row('d', 4)],
      { a: node('BASELINE', 2), b: node('BASELINE', 2), c: node('DEEP_VERIFIED', 1), d: undefined },
      { a: 'PL' },
    );
    expect(await t.server.tick()).toEqual({
      seen: 4,
      started: 1,
      skipped: 3,
      unbound: 0,
      joined: 0,
      failed: 0,
      wrapped: true,
    });
    expect(t.started).toEqual([
      [{ layer: 'PROGRAM_SPEC', nodeKey: 'a', season: '2027-FALL', targetKey: 'a', countryIso2: 'PL' }, 2],
    ]);
  });

  it('an unbound node (no crawl target) is never started and reported ONCE as P1 WIKI_VERIFY_UNBOUND across polls', async () => {
    const t = build([row('PL-X', 1, 'CITY')], { 'PL-X': node('BASELINE', 1) }, {});
    expect((await t.server.tick()).unbound).toBe(1);
    expect((await t.server.tick()).unbound).toBe(1);
    expect(t.started).toEqual([]);
    expect(t.events).toEqual([
      { event: 'WIKI_VERIFY_UNBOUND', severity: 'P1', layer: 'CITY', node_id: 'PL-X' },
    ]);
  });

  it('a failing row is reported (P2) and does not stop the batch; serve() stops on abort', async () => {
    const events: Array<Record<string, unknown>> = [];
    let calls = 0;
    const server = new VerifyRequestServer({
      source: pagedSource([row('a', 1), row('b', 1)]),
      layers: { findNode: (() => Promise.resolve(node('BASELINE', 1))) as never },
      targets: { findTargetByKey: (k) => Promise.resolve({ targetKey: k, countryIso2: 'PL' } as never) },
      start: () => {
        calls += 1;
        return calls === 1 ? Promise.reject(new Error('boom')) : Promise.resolve(STARTED);
      },
      log: (e) => events.push(e),
    });
    expect(await server.tick()).toMatchObject({ started: 1, failed: 1 });
    expect(events[0]).toMatchObject({ event: 'WIKI_VERIFY_REQUEST_FAILED', severity: 'P2', node_id: 'a' });
    const stop = new AbortController();
    const done = server.serve(stop.signal, 5);
    await new Promise((r) => setTimeout(r, 30));
    stop.abort();
    await done;
    expect(calls).toBeGreaterThan(2);
  });
});

describe('[T5-M-B][HIGH-2] verification inbox: a keyset walk over the whole 24 h window, bounded by examined rows and by starts', () => {
  const baseline = () => ({ depth: 'BASELINE' as const, version: 1 });
  const satisfied = (i: number): VerifyRequestRow => ({
    layer: 'PROGRAM_SPEC',
    nodeKey: `done-${String(i).padStart(4, '0')}`,
    season: '2027-FALL',
    expectedVersion: 1,
    requestedAt: new Date(i),
  });
  const fresh = (): VerifyRequestRow => ({
    layer: 'PROGRAM_SPEC',
    nodeKey: 'fresh',
    season: '2027-FALL',
    expectedVersion: 1,
    requestedAt: new Date(999_999),
  });
  const harness = (rows: VerifyRequestRow[], bounds?: VerifyServerDeps['bounds'], now?: () => number) => {
    const started: string[] = [];
    const events: Array<Record<string, unknown>> = [];
    const server = new VerifyRequestServer({
      source: pagedSource(rows),
      layers: {
        // every `done-*` node was already promoted by an earlier tick; only the fresh request is still BASELINE
        findNode: ((_l: string, k: string) =>
          Promise.resolve(
            k.startsWith('done-') ? { depth: 'DEEP_VERIFIED', version: 2 } : baseline(),
          )) as never,
      },
      targets: { findTargetByKey: (k) => Promise.resolve({ targetKey: k, countryIso2: 'PL' } as never) },
      start: (t) => (started.push(t.nodeKey), Promise.resolve(STARTED)),
      log: (e) => events.push(e),
      ...(bounds === undefined ? {} : { bounds }),
      ...(now === undefined ? {} : { now }),
    });
    return { server, started, events };
  };
  const rows25 = (): VerifyRequestRow[] => [...Array.from({ length: 25 }, (_, i) => satisfied(i)), fresh()];

  it('25 handled requests ahead of one fresh BASELINE request: ONE tick starts it', async () => {
    const t = harness(rows25());
    expect(await t.server.tick()).toEqual({
      seen: 26,
      started: 1,
      skipped: 25,
      unbound: 0,
      joined: 0,
      failed: 0,
      wrapped: true,
    });
    expect(t.started).toEqual(['fresh']);
  });

  it('CONTROL: the former single LIMIT-20 page starves the same request (page 20, at most 20 rows examined)', async () => {
    const t = harness(rows25(), { page: 20, maxExamined: 20 });
    expect(await t.server.tick()).toMatchObject({ seen: 20, started: 0, skipped: 20 });
    expect(t.started).toEqual([]);
  });

  it('examines at most 500 rows per tick (the rest is the next tick) and never reads past a short page', async () => {
    const many = Array.from({ length: 700 }, (_, i) => satisfied(i));
    const t = harness(many);
    expect((await t.server.tick()).seen).toBe(500);
    const few = harness(many.slice(0, 120));
    expect((await few.server.tick()).seen).toBe(120);
  });

  it('caps STARTS per tick, not rows: 60 cold requests start 50, the other 10 wait for the next tick', async () => {
    const cold = Array.from({ length: 60 }, (_, i) => ({
      ...fresh(),
      nodeKey: `cold-${String(i).padStart(3, '0')}`,
    }));
    const t = harness(cold);
    expect((await t.server.tick()).started).toBe(50);
    expect(t.started).toHaveLength(50);
    expect(t.started.at(0)).toBe('cold-000');
  });

  it('[L-3] the already-reported unbound set is forgotten daily and holds at most 1000 keys', async () => {
    let at = 0;
    const cities = (n: number): VerifyRequestRow[] =>
      Array.from({ length: n }, (_, i) => ({
        layer: 'CITY' as const,
        nodeKey: `PL-${String(i).padStart(5, '0')}`,
        season: '2027-FALL',
        expectedVersion: 1,
        requestedAt: new Date(i),
      }));
    const events: Array<Record<string, unknown>> = [];
    const server = new VerifyRequestServer({
      source: pagedSource(cities(3)),
      layers: { findNode: (() => Promise.resolve({ depth: 'BASELINE', version: 1 })) as never },
      targets: { findTargetByKey: () => Promise.resolve(undefined) },
      start: () => Promise.resolve(STARTED),
      log: (e) => events.push(e),
      now: () => at,
    });
    await server.tick();
    await server.tick();
    expect(events).toHaveLength(3); // once per node
    at = 86_400_001; // a day later the memory is gone: the still-unbound nodes are reported again
    await server.tick();
    expect(events).toHaveLength(6);

    // the memory never grows past 1000 keys: beyond it a node is re-reported every tick (loud, never a leak)
    const flood = new VerifyRequestServer({
      source: pagedSource(cities(1001)),
      layers: { findNode: (() => Promise.resolve({ depth: 'BASELINE', version: 1 })) as never },
      targets: { findTargetByKey: () => Promise.resolve(undefined) },
      start: () => Promise.resolve(STARTED),
      log: (e) => events.push(e),
      bounds: { maxExamined: 2000 },
    });
    events.length = 0;
    await flood.tick();
    await flood.tick();
    expect(events).toHaveLength(1001 + 1); // second tick: only the 1001st (never remembered) is reported again
  });
});

describe('[T5-M-C][TC-13 MEDIUM-C] the start budget is spent on runs this tick CREATED; the scan position is carried across ticks', () => {
  const req = (key: string, i: number): VerifyRequestRow => ({
    layer: 'PROGRAM_SPEC',
    nodeKey: key,
    season: '2027-FALL',
    expectedVersion: 1,
    requestedAt: new Date(i),
  });
  const errored = Array.from({ length: 60 }, (_, i) => req(`err-${String(i).padStart(3, '0')}`, i));
  const rows = [...errored, req('zz-fresh', 1000)];
  const harness = (outcomeOf: (key: string) => VerifyStartOutcome, bounds?: VerifyServerDeps['bounds']) => {
    const started: string[] = [];
    const events: Array<Record<string, unknown>> = [];
    const server = new VerifyRequestServer({
      source: pagedSource(rows),
      layers: { findNode: (() => Promise.resolve({ depth: 'BASELINE', version: 1 })) as never },
      targets: { findTargetByKey: (k) => Promise.resolve({ targetKey: k, countryIso2: 'PL' } as never) },
      start: (t) => (started.push(t.nodeKey), Promise.resolve(outcomeOf(t.nodeKey))),
      log: (e) => events.push(e),
      ...(bounds === undefined ? {} : { bounds }),
    });
    return { server, started, events };
  };
  const existing =
    (status: string) =>
    (key: string): VerifyStartOutcome =>
      key === 'zz-fresh' ? STARTED : { outcome: 'EXISTS', status };

  it('60 requests whose run already exists (ERROR) ahead of ONE fresh node: the fresh one starts in the SAME tick; ONE P1 per failed node', async () => {
    const t = harness(existing('ERROR'));
    expect(await t.server.tick()).toMatchObject({ started: 1, joined: 60, seen: 61 });
    expect(t.started.at(-1)).toBe('zz-fresh');
    const failed = t.events.filter((e) => e['event'] === 'WIKI_VERIFY_FAILED_PENDING');
    expect(failed).toHaveLength(60);
    expect(failed[0]).toMatchObject({ severity: 'P1', layer: 'PROGRAM_SPEC', node_id: 'err-000' });
    await t.server.tick(); // the next day-less tick re-joins them without a second P1 each
    expect(t.events.filter((e) => e['event'] === 'WIKI_VERIFY_FAILED_PENDING')).toHaveLength(60);
  });

  it('CONTROL: counting a joined run as a start (the former behaviour) exhausts the 50-start budget on the ERROR rows and the fresh node waits', async () => {
    const t = harness(() => STARTED);
    expect(await t.server.tick()).toMatchObject({ started: 50 });
    expect(t.started).not.toContain('zz-fresh');
  });

  it('a run still IN FLIGHT or finished (PENDING / SUCCESS) is joined at no cost and raises no alert', async () => {
    const t = harness(existing('PENDING'));
    expect(await t.server.tick()).toMatchObject({ started: 1, joined: 60 });
    expect(t.events).toEqual([]);
  });

  it('the cursor is carried: ticks bounded to 20 rows walk the window and the SAME fresh node is reached on the 4th tick; the end wraps to the head', async () => {
    const t = harness(existing('SUCCESS'), { page: 20, maxExamined: 20 });
    const reports = [];
    for (let i = 0; i < 4; i += 1) reports.push(await t.server.tick());
    expect(reports.map((r) => r.started)).toEqual([0, 0, 0, 1]);
    expect(reports.map((r) => r.wrapped)).toEqual([false, false, false, true]);
    expect((await t.server.tick()).seen).toBe(20); // wrapped: back at the head
  });
});

describe('[T5-M-B] revalidate-quarantined (pure parts)', () => {
  it('reason >= 10 characters and an admin handle are required before anything runs', () => {
    expect(() => validateRevalidateRequest({ actor: 'ops-admin', reason: '123456789' })).toThrow(
      /at least 10/,
    );
    expect(() => validateRevalidateRequest({ actor: 'x', reason: '1234567890' })).toThrow(/admin handle/);
    expect(() => validateRevalidateRequest({ actor: 'ops-admin', reason: '1234567890' })).not.toThrow();
  });

  const deps = (quarantined: Array<{ layer: WikiLayer; nodeKey: string; version: number }>) => {
    const receipts: unknown[] = [];
    const verified: Array<[NodeTarget, number]> = [];
    const d: RevalidateDeps = {
      layers: {
        listQuarantined: () => Promise.resolve(quarantined),
        recordHumanReceipt: (r) => (receipts.push(r), Promise.resolve(`rev-${receipts.length}`)),
        transaction: (work) =>
          work({ recordHumanReceipt: (r) => (receipts.push(r), Promise.resolve(`rev-${receipts.length}`)) }),
      },
      targets: {
        findTargetByKey: (k) =>
          Promise.resolve(k.startsWith('bound') ? ({ targetKey: k, countryIso2: 'PL' } as never) : undefined),
      },
      verify: (t, v) => {
        verified.push([t, v]);
        return Promise.resolve({ status: 'DEEP_VERIFIED' });
      },
      log: () => undefined,
    };
    return { d, receipts, verified };
  };
  const req = { actor: 'ops-admin', reason: 'a long enough reason', dryRun: false };

  it('a dry run writes no receipt and starts nothing; a real run writes the HUMAN receipt first and marks the target as a revalidation', async () => {
    const q = [{ layer: 'PROGRAM_SPEC' as const, nodeKey: 'bound:p:2027-FALL', version: 4 }];
    const dry = deps(q);
    expect(await revalidateQuarantined(dry.d, { ...req, dryRun: true })).toEqual([
      { ...q[0], outcome: 'DRY_RUN' },
    ]);
    expect(dry.receipts).toEqual([]);
    expect(dry.verified).toEqual([]);
    const real = deps(q);
    const lines = await revalidateQuarantined(real.d, req);
    expect(lines[0]).toMatchObject({ outcome: 'RERUN', status: 'DEEP_VERIFIED' });
    expect(real.receipts).toEqual([
      { ...q[0], reason: '[CLI:ops-admin] revalidate-quarantined: a long enough reason' },
    ]);
    expect(real.verified[0]?.[0]).toMatchObject({
      season: '2027-FALL',
      revalidation: { actor: 'ops-admin', receiptRevisionId: 'rev-1' },
    });
    expect(real.verified[0]?.[1]).toBe(4);
  });

  it('a node with no crawl target (UNBOUND_TARGET) or no season in its key (NEEDS_SEASON) is reported and left alone; --season supplies it', async () => {
    const q = [
      { layer: 'PROGRAM_SPEC' as const, nodeKey: 'other:p:2027-FALL', version: 1 },
      { layer: 'CITY' as const, nodeKey: 'bound-city', version: 1 },
    ];
    const t = deps(q);
    expect((await revalidateQuarantined(t.d, req)).map((l) => l.outcome)).toEqual([
      'UNBOUND_TARGET',
      'NEEDS_SEASON',
    ]);
    expect(t.receipts).toEqual([]);
    const withSeason = deps(q);
    expect(
      (await revalidateQuarantined(withSeason.d, { ...req, season: '2027-FALL' })).map((l) => l.outcome),
    ).toEqual(['UNBOUND_TARGET', 'RERUN']);
  });
});
