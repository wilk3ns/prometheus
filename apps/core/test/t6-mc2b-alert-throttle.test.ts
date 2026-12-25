import { describe, expect, it } from 'vitest';
import {
  GLOBAL_PAGE_LIMIT,
  renderThrottleDigest,
  throttleVerdict,
  TicketAlertDispatcher,
  type AlertThrottle,
  type UnalertedTicket,
} from '../src/modules/ops/index.js';

/** [T6-M-C2b][ENG-T6 section 6 M1, architect C1 section 5.4][guardrails: SEC-05.3 ops alerts] the page-rate policy and its place in the dispatcher. */
describe('[T6-M-C2b][M1] the throttle policy', () => {
  it('a P0 always pages, whatever the windows hold', () => {
    expect(throttleVerdict({ priority: 'P0', applicantPagedRecently: true, globalSent: 99 })).toBe('SEND');
  });
  it('a non-P0 pages while the window has room, and is held back at the limit (CONTROL: the sixth, not the fifth)', () => {
    expect(
      throttleVerdict({ priority: 'P1', applicantPagedRecently: false, globalSent: GLOBAL_PAGE_LIMIT - 1 }),
    ).toBe('SEND');
    expect(
      throttleVerdict({ priority: 'P1', applicantPagedRecently: false, globalSent: GLOBAL_PAGE_LIMIT }),
    ).toBe('SUPPRESS');
  });
  it('the per-applicant rule is checked first and holds back an applicant paged in the last two hours even when the window is empty', () => {
    expect(throttleVerdict({ priority: 'P1', applicantPagedRecently: true, globalSent: 0 })).toBe('SUPPRESS');
  });
  it('the digest line holds two numbers and a UTC instant, nothing else', () => {
    expect(renderThrottleDigest({ suppressed: 3, windowStart: new Date('2026-12-11T10:20:00Z') })).toBe(
      '[DIGEST] 3 alerts held back | window 2026-12-11T10:20:00Z',
    );
    expect(
      renderThrottleDigest({ suppressed: Number.NaN, windowStart: new Date('2026-12-11T10:20:00Z') }),
    ).toContain('0 alerts');
  });
});

describe('[T6-M-C2b][M1] the dispatcher asks the throttle before it pages', () => {
  const p1 = (n: number): UnalertedTicket => ({
    id: `t-${n}`,
    priority: 'P1',
    category: 'X_PROBE',
    rollCount: 1,
    applicantId: null,
    raisedByOps: false,
  });
  function world(verdicts: Record<string, 'SEND' | 'SUPPRESS'>, failSend = false, failDecide = false) {
    const sent: string[] = [];
    const given: string[] = [];
    const stamped: string[] = [];
    const released: string[] = [];
    const throttle: AlertThrottle = {
      decide: (t) =>
        failDecide ? Promise.reject(new Error('db down')) : Promise.resolve(verdicts[t.id] ?? 'SEND'),
      giveBack: (t) => (given.push(t.id), Promise.resolve()),
      sendDueDigests: (send) => send('[DIGEST] 1 alerts held back | window x').then(() => 1),
      purge: () => Promise.resolve(0),
    };
    const d = new TicketAlertDispatcher({
      store: {
        unalerted: () => Promise.resolve([p1(1), p1(2)]),
        markAlerted: (ids) => (stamped.push(...ids), Promise.resolve()),
      },
      sink: {
        send: (text) => (failSend ? Promise.reject(new Error('down')) : (sent.push(text), Promise.resolve())),
      },
      claim: () => Promise.resolve(true),
      release: (id) => (released.push(id), Promise.resolve()),
      log: () => undefined,
      throttle,
    });
    return { d, sent, given, stamped, released };
  }

  it('a held-back ticket is not paged and not stamped by the dispatcher (the throttle stamped it); the other pages; the digest goes out', async () => {
    const w = world({ 't-2': 'SUPPRESS' });
    expect(await w.d.run()).toEqual({ sent: 1, failed: 0 });
    expect(w.stamped).toEqual(['t-1']);
    expect(w.sent).toHaveLength(2);
    expect(w.sent[1]).toContain('[DIGEST]');
  });
  it('CONTROL: without a verdict of SUPPRESS both tickets page', async () => {
    expect(await world({}).d.run()).toEqual({ sent: 2, failed: 0 });
  });
  it('a failed page returns its quota to the throttle', async () => {
    const w = world({}, true);
    expect(await w.d.run()).toEqual({ sent: 0, failed: 1 });
    expect(w.given).toEqual(['t-1']);
  });
  it('[review C1 L-7] a throttle that throws after the claim gives the claim back (the page is delayed by one sweep, not by the claim window); CONTROL: a healthy throttle releases nothing', async () => {
    const w = world({}, false, true);
    await expect(w.d.run()).rejects.toThrow('db down');
    expect(w.released).toEqual(['t-1', 't-2']);
    expect(w.sent).toEqual(['[DIGEST] 1 alerts held back | window x']);
    const healthy = world({});
    await healthy.d.run();
    expect(healthy.released).toEqual([]);
  });
});
