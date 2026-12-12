import { describe, expect, it } from 'vitest';
import type { InboxStore, InboxTx } from '../src/inbox/ports.js';
import {
  APPLY_FAILURES_BEFORE_CLOSE,
  FAILED_REQUEST_COOLDOWN_MS,
  InboxProcessor,
} from '../src/inbox/request-processor.js';

/**
 * [T6-M-C2b][ADR-020] the processor's own contract against a scripted store (the real-row proofs are `inbox-requests.it.ts` and `inbox-kinds.it.ts`): a request that
 * another replica holds is skipped, a request that already has its outcome is never applied again, and a request that throws is rolled back and left alone for a
 * minute (it is not marked handled, and it does not flood the log).
 */
function harness(over: { lock?: boolean; hasOutcome?: boolean; throwOnLoad?: boolean; kind?: string } = {}) {
  const calls: string[] = [];
  const outcomes: unknown[] = [];
  const logs: Record<string, unknown>[] = [];
  let clock = 1_000_000;
  let loads = 0;
  const tx = {
    tryLock: () => (calls.push('lock'), Promise.resolve(over.lock ?? true)),
    hasOutcome: () => (calls.push('hasOutcome'), Promise.resolve(over.hasOutcome ?? false)),
    writeOutcome: (o: unknown) => (outcomes.push(o), Promise.resolve()),
    // with `throwOnLoad` every apply attempt fails; from the limit on, each attempt is followed by the closing transaction's own load, which answers with the request's kind
    load: () => {
      calls.push('load');
      loads += 1;
      return over.throwOnLoad === true &&
        (loads <= APPLY_FAILURES_BEFORE_CLOSE || (loads - APPLY_FAILURES_BEFORE_CLOSE) % 2 === 0)
        ? Promise.reject(new Error('connection reset'))
        : Promise.resolve(over.kind === undefined ? undefined : { kind: over.kind });
    },
  } as unknown as InboxTx;
  const store: InboxStore = {
    pendingIds: () => Promise.resolve(['r1']),
    transaction: (work) => work(tx),
  };
  const processor = new InboxProcessor({
    store,
    verifier: {} as never,
    rpId: 'ops.it.example.eu',
    origin: 'https://ops.it.example.eu',
    policy: { publicBaseDomain: 'it.example.eu', fixtureHosts: [] },
    cards: { publish: () => Promise.resolve() },
    now: () => new Date(clock),
    log: (e) => void logs.push(e),
  });
  return { processor, calls, logs, outcomes, advance: (ms: number) => (clock += ms) };
}

describe('[T6-M-C2b] inbox processor', () => {
  it('a request another replica holds is SKIPPED before anything is read; CONTROL: with the lock it is read', async () => {
    const held = harness({ lock: false });
    expect(await held.processor.processOne('r1')).toBe('SKIPPED');
    expect(held.calls).toEqual(['lock']);
    const free = harness();
    await free.processor.processOne('r1');
    expect(free.calls).toEqual(['lock', 'hasOutcome', 'load']);
  });

  it('a request that already has its outcome is SKIPPED and never loaded', async () => {
    const done = harness({ hasOutcome: true });
    expect(await done.processor.processOne('r1')).toBe('SKIPPED');
    expect(done.calls).toEqual(['lock', 'hasOutcome']);
  });

  it('a request that throws is logged once per cooldown and not retried inside it; CONTROL: after the cooldown it is tried again', async () => {
    const h = harness({ throwOnLoad: true });
    expect(await h.processor.tick()).toMatchObject({ seen: 1, failed: 1 });
    expect(await h.processor.tick()).toMatchObject({ seen: 1, failed: 0 });
    expect(h.logs).toHaveLength(1);
    expect(h.logs[0]).toMatchObject({
      event: 'WIKI_REQUEST_PROCESS_FAILED',
      severity: 'P1',
      request_id: 'r1',
    });
    h.advance(FAILED_REQUEST_COOLDOWN_MS + 1);
    expect(await h.processor.tick()).toMatchObject({ failed: 1 });
    expect(h.logs).toHaveLength(2);
  });

  it('[review C1 M-2] a request that keeps throwing is CLOSED after the limit: one REJECTED_INVALID / APPLY_ERROR outcome (so it ends and frees the inbox page); CONTROL: one attempt short of the limit writes none', async () => {
    const h = harness({ throwOnLoad: true, kind: 'HUMAN_EDIT' });
    for (let attempt = 1; attempt < APPLY_FAILURES_BEFORE_CLOSE; attempt += 1) {
      await h.processor.tick();
      h.advance(FAILED_REQUEST_COOLDOWN_MS + 1);
    }
    expect(h.outcomes).toEqual([]);
    await h.processor.tick();
    expect(h.outcomes).toEqual([
      {
        requestId: 'r1',
        outcome: 'REJECTED_INVALID',
        detailCode: 'APPLY_ERROR',
        nodeRevisionId: null,
        receiptId: null,
      },
    ]);
  });

  it('[review C2 N-2] an urgent quarantine is NEVER closed: past the limit it keeps retrying each cooldown and logs a P0 each time; CONTROL: the same failures on a HUMAN_EDIT close it', async () => {
    const urgent = harness({ throwOnLoad: true, kind: 'QUARANTINE_URGENT' });
    for (let attempt = 1; attempt <= APPLY_FAILURES_BEFORE_CLOSE + 2; attempt += 1) {
      await urgent.processor.tick();
      urgent.advance(FAILED_REQUEST_COOLDOWN_MS + 1);
    }
    expect(urgent.outcomes).toEqual([]);
    const p0 = urgent.logs.filter((l) => l['severity'] === 'P0');
    expect(p0.length).toBeGreaterThanOrEqual(1);
    expect(p0[0]).toMatchObject({ event: 'WIKI_URGENT_QUARANTINE_UNAPPLIED', request_id: 'r1' });
    const ordinary = harness({ throwOnLoad: true, kind: 'HUMAN_EDIT' });
    for (let attempt = 1; attempt <= APPLY_FAILURES_BEFORE_CLOSE; attempt += 1) {
      await ordinary.processor.tick();
      ordinary.advance(FAILED_REQUEST_COOLDOWN_MS + 1);
    }
    expect(ordinary.outcomes).toHaveLength(1);
  });
});
