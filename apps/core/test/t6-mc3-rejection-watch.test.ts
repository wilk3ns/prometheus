import { describe, expect, it } from 'vitest';
import { CuratorRejectionWatch } from '../src/modules/admin/app/curator-rejection-watch.js';
import type { RejectedRequestSource } from '../src/modules/admin/app/ops-ports.js';
import type { Incident, IncidentSinkPort } from '../src/modules/ops/index.js';

/**
 * [T6-M-C3][review MC2B-C3 N-6][guardrails: CB-04 refund-signal quarantine is paged P0; signals are never head-of-line blocked by a lower-priority source] one failing source or
 * one poison row cannot starve the stuck-urgent P0.
 */
const sink = (failOn?: (incident: Incident) => boolean) => {
  const raised: Incident[] = [];
  const port = {
    raise: (incident: Incident) => {
      if (failOn?.(incident) === true) return Promise.reject(new Error('constraint violation'));
      raised.push(incident);
      return Promise.resolve();
    },
  } as unknown as IncidentSinkPort;
  return { raised, port };
};

const source = (overrides: Partial<RejectedRequestSource>): RejectedRequestSource => ({
  unticketed: () => Promise.resolve([]),
  applyErrors: () => Promise.resolve([]),
  stuckUrgent: () => Promise.resolve([]),
  ...overrides,
});

describe('[T6-M-C3][N-6] CuratorRejectionWatch.tick isolates its sources', () => {
  it('source 1 throws on read: the urgent P0 still fires, the failure is a P2 line naming the source', async () => {
    const { raised, port } = sink();
    const logs: Record<string, unknown>[] = [];
    const watch = new CuratorRejectionWatch(
      source({
        unticketed: () => Promise.reject(new Error('read failed')),
        stuckUrgent: () => Promise.resolve([{ requestId: 'r-urgent', source: 'CB04_BREAKER' }]),
      }),
      port,
      (event) => logs.push(event),
    );
    expect(await watch.tick()).toBe(1);
    expect(raised.map((i) => `${i.priority} ${i.category}`)).toEqual(['P0 WIKI_URGENT_QUARANTINE_STUCK']);
    expect(logs).toEqual([{ event: 'WIKI_REJECTION_WATCH_FAILED', severity: 'P2', source: 'unticketed' }]);
  });

  it('a poison row in source 1 (its raise always throws) neither starves its own later rows nor the urgent P0', async () => {
    const { raised, port } = sink((i) => i.priority === 'P1' && JSON.stringify(i.summary).includes('poison'));
    const logs: Record<string, unknown>[] = [];
    const watch = new CuratorRejectionWatch(
      source({
        unticketed: () =>
          Promise.resolve([
            { requestId: 'poison', detail: 'PAYLOAD_HASH_MISMATCH' },
            { requestId: 'good', detail: 'PAYLOAD_HASH_MISMATCH' },
          ]),
        applyErrors: () => Promise.resolve([{ requestId: 'poison-2', kind: 'HUMAN_EDIT' }]),
        stuckUrgent: () => Promise.resolve([{ requestId: 'r-urgent', source: 'BACKOFFICE' }]),
      }),
      port,
      (event) => logs.push(event),
    );
    expect(await watch.tick()).toBe(2);
    expect(raised.map((i) => i.category)).toEqual(['WIKI_STEP_UP_REJECTED', 'WIKI_URGENT_QUARANTINE_STUCK']);
    expect(logs.map((l) => l['event'])).toEqual([
      'WIKI_REJECTION_WATCH_ROW_FAILED',
      'WIKI_REJECTION_WATCH_ROW_FAILED',
    ]);
  });

  it('all three sources throw: nothing is thrown, zero raised, three P2 lines', async () => {
    const boom = () => Promise.reject(new Error('down'));
    const { port } = sink();
    const logs: Record<string, unknown>[] = [];
    const watch = new CuratorRejectionWatch(
      source({ unticketed: boom, applyErrors: boom, stuckUrgent: boom }),
      port,
      (event) => logs.push(event),
    );
    expect(await watch.tick()).toBe(0);
    expect(logs.map((l) => l['source'])).toEqual(['unticketed', 'applyErrors', 'stuckUrgent']);
  });
});
