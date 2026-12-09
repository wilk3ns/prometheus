import { ApiError } from '@prometheus/contracts';
import { describe, expect, it } from 'vitest';
import type { RateLimitPort } from '@prometheus/infra-ports';
import {
  ProfileService,
  type AccountEraser,
  type IdentityCrypto,
  type IdentityStore,
  type PendingDeletion,
  type ProfileServiceDeps,
} from '../src/modules/identity/index.js';

/**
 * [T5-G3][U-T4-1] the WF-21 pass over paused erasure requests: keyset paging (a permanent block at the head of the list never
 * starves the cleared requests behind it), the withdrawn request, and the re-armed once-only announcements. The store and the
 * eraser are in-memory fakes of exactly the ports the pass touches.
 */
const AT = new Date('2026-12-01T00:00:00Z');
const NOW = new Date('2026-12-06T00:00:00Z');
/** Announcements are process-wide (by design), so every test uses its own id range. */
let base = 0;
const idOf = (n: number): string => `00000000-0000-7000-8000-${String(base + n).padStart(12, '0')}`;

interface World {
  readonly pending: PendingDeletion[];
  readonly blocked: Set<string>;
  readonly prepared: Array<{ id: string; requirePending: boolean | undefined }>;
  readonly erased: string[];
  readonly events: Array<Record<string, unknown>>;
  prepareFails: (id: string) => Error | undefined;
  finalizeFails: (id: string) => Error | undefined;
}

function world(n: number): World {
  base += 1000;
  return {
    pending: Array.from({ length: n }, (_, i) => ({
      applicantId: idOf(i + 1),
      firstRequestedAt: new Date(AT.getTime() + i * 1000),
    })),
    blocked: new Set(),
    prepared: [],
    erased: [],
    events: [],
    prepareFails: () => undefined,
    finalizeFails: () => undefined,
  };
}

function serviceOf(w: World, opts: { readonly pagesIgnoreCursor?: boolean } = {}): ProfileService {
  const store = {
    listPendingDeletion: (limit: number, after?: PendingDeletion) =>
      Promise.resolve(
        w.pending
          .filter((p) => !w.erased.includes(p.applicantId))
          .filter(
            (p) =>
              opts.pagesIgnoreCursor === true ||
              after === undefined ||
              p.firstRequestedAt.getTime() > after.firstRequestedAt.getTime() ||
              (p.firstRequestedAt.getTime() === after.firstRequestedAt.getTime() &&
                p.applicantId > after.applicantId),
          )
          .slice(0, limit),
      ),
    eraseIn: () => Promise.resolve(true),
  } as unknown as IdentityStore;
  const eraser: AccountEraser = {
    isBlocked: (id) => Promise.resolve(w.blocked.has(id)),
    prepare: (id, options) => {
      w.prepared.push({ id, requirePending: options?.requirePending });
      const failure = w.prepareFails(id);
      return failure === undefined ? Promise.resolve() : Promise.reject(failure);
    },
    finalize: (id) => {
      const failure = w.finalizeFails(id);
      if (failure !== undefined) return Promise.reject(failure);
      w.erased.push(id);
      return Promise.resolve(true);
    },
  };
  // crypto and the rate limiter are not touched by the sweep
  const deps: ProfileServiceDeps = {
    store,
    crypto: {} as unknown as IdentityCrypto,
    rateLimit: {} as unknown as RateLimitPort,
    clock: { now: () => NOW },
    telegramBotUrl: 'https://t.me/TestBot',
    cleanupHooks: [],
    eraser,
    erasureParticipants: [],
    afterErasure: [],
    log: (e) => {
      w.events.push(e);
    },
  };
  return new ProfileService(deps);
}

describe('[T5-G3][U-T4-1] autoErasePending', () => {
  it('21 permanently blocked requests ahead of 1 cleared one: the cleared one is still erased (keyset paging past the blocks)', async () => {
    const w = world(22);
    for (let i = 1; i <= 21; i += 1) w.blocked.add(idOf(i));
    const report = await serviceOf(w).autoErasePending(20);
    expect(report).toEqual({ erased: 1, stillBlocked: 21, withdrawn: 0, failed: 0 });
    expect(w.erased).toEqual([idOf(22)]);
  });

  it('control: a lister that cannot continue past the first page (the old limit-only query) never reaches the cleared request', async () => {
    const w = world(22);
    for (let i = 1; i <= 21; i += 1) w.blocked.add(idOf(i));
    const report = await serviceOf(w, { pagesIgnoreCursor: true }).autoErasePending(20);
    expect(report.erased).toBe(0);
    expect(w.erased).toEqual([]);
  });

  it('the pass stops after `limit` erasure attempts even when more cleared requests wait', async () => {
    const w = world(30);
    const report = await serviceOf(w).autoErasePending(20);
    expect(report.erased).toBe(20);
    expect(w.erased).toHaveLength(20);
    expect((await serviceOf(w).autoErasePending(20)).erased).toBe(10);
  });

  it('the system retry re-marks ONLY a still-pending request (requirePending), and a request withdrawn in between is counted, not erased', async () => {
    const w = world(2);
    w.prepareFails = (id) =>
      id === idOf(1) ? new ApiError('STATE_CONFLICT', 'the deletion request was withdrawn') : undefined;
    const report = await serviceOf(w).autoErasePending();
    expect(report).toEqual({ erased: 1, stillBlocked: 0, withdrawn: 1, failed: 0 });
    expect(w.prepared.every((p) => p.requirePending === true)).toBe(true);
    expect(w.erased).toEqual([idOf(2)]);
  });

  it('a block that comes back re-arms ACCOUNT_DELETE_BLOCK_RESOLVED (it pages again on the next clearing)', async () => {
    const w = world(1);
    const svc = serviceOf(w);
    w.finalizeFails = () => new Error('transient');
    await svc.autoErasePending(); // clear -> P1 once, erase fails
    await svc.autoErasePending(); // still clear, same P1 is NOT repeated
    const resolved = () => w.events.filter((e) => e['event'] === 'ACCOUNT_DELETE_BLOCK_RESOLVED');
    expect(resolved()).toHaveLength(1);
    w.blocked.add(idOf(1));
    await svc.autoErasePending(); // blocked again
    w.blocked.delete(idOf(1));
    await svc.autoErasePending(); // cleared again -> pages again
    expect(resolved()).toHaveLength(2);
  });

  it('ACCOUNT_AUTO_ERASE_FAILED pages ONCE per failing request (not every tick) and re-arms after a success', async () => {
    const w = world(1);
    const svc = serviceOf(w);
    const boom = new Error('boom');
    w.finalizeFails = () => boom;
    await svc.autoErasePending();
    await svc.autoErasePending();
    await svc.autoErasePending();
    const failed = () => w.events.filter((e) => e['event'] === 'ACCOUNT_AUTO_ERASE_FAILED');
    expect(failed()).toHaveLength(1);
    expect(failed()[0]).toMatchObject({ severity: 'P1', applicantId: idOf(1) });
    w.finalizeFails = () => undefined;
    expect((await svc.autoErasePending()).erased).toBe(1);
  });
});
