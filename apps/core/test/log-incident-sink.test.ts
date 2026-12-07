import { describe, expect, it } from 'vitest';
import { LogIncidentSink } from '../src/modules/vault/infra/log-incident-sink.js';

/** [T6-G3][reviewer M-6] a sweep that finds the same exhausted document every tick raises ONE incident per key, not one per tick. */
describe('[M-6] LogIncidentSink: one line per dedupeKey', () => {
  const exhausted = (documentId: string) =>
    ({
      priority: 'P1',
      category: 'DOCUMENT_REDRIVE_EXHAUSTED',
      dedupeKey: `DOC_REDRIVE:${documentId}`,
      summary: { documentId, runs: 6 },
    }) as const;

  it('the same key logs once across repeated sweeps; another key logs again', async () => {
    const lines: Array<Record<string, unknown>> = [];
    const sink = new LogIncidentSink((e) => lines.push(e));
    for (let tick = 0; tick < 5; tick += 1) await sink.raise(exhausted('d1'));
    await sink.raise(exhausted('d2'));
    expect(lines.map((l) => l['dedupeKey'])).toEqual(['DOC_REDRIVE:d1', 'DOC_REDRIVE:d2']);
    expect(lines[0]).toMatchObject({
      event: 'INCIDENT_RAISED',
      severity: 'P1',
      category: 'DOCUMENT_REDRIVE_EXHAUSTED',
      runs: 6,
    });
  });

  it('CONTROL: without the dedupe (a sink that logs every raise) five sweeps would page five times', async () => {
    const lines: unknown[] = [];
    const everyTime = { raise: (i: unknown) => (lines.push(i), Promise.resolve()) };
    for (let tick = 0; tick < 5; tick += 1) await everyTime.raise(exhausted('d1'));
    expect(lines).toHaveLength(5);
  });
});
