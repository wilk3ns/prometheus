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
function harness(over: { lock?: boolean; hasOutcome?: boolean; throwOnLoad?: boolean } = {}) {
  const calls: string[] = [];
  const outcomes: unknown[] = [];
  const logs: Record<string, unknown>[] = [];
  let clock = 1_000_000;
  const tx = {
    tryLock: () => (calls.push('lock'), Promise.resolve(over.lock ?? true)),
    hasOutcome: () => (calls.push('hasOutcome'), Promise.resolve(over.hasOutcome ?? false)),
    writeOutcome: (o: unknown) => (outcomes.push(o), Promise.resolve()),
    load: () => {
      calls.push('load');
      return over.throwOnLoad === true
        ? Promise.reject(new Error('connection reset'))
        : Promise.resolve(undefined);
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
    const h = harness({ throwOnLoad: true });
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
});
