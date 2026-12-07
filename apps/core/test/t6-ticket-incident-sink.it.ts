import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { adminSql } from '@prometheus/db/testing';
import { incidentKey, TicketIncidentSink } from '../src/modules/ops/index.js';
import { toRequirementCode } from '../src/durable/durable-types.js';
import { openHarness, type Harness } from './support/core-it.js';

const count = (key: string, where = "status IN ('OPEN','IN_PROGRESS')"): number =>
  Number(adminSql(`SELECT count(*) FROM ops.discrepancy_ticket WHERE dedupe_key = '${key}' AND ${where}`));

/**
 * [T6-M-A1][TC-18 3.3, TC-20 M-12, architect A-4] the production incident sink is the `ops.discrepancy_ticket` adapter: one OPEN ticket
 * per dedupe key (a sweep that finds the same problem again rolls the digest counter), a resolved ticket lets the next occurrence open a
 * new one, and the stored summary is exactly the typed PII-free summary. CONTROL: a direct INSERT with the same key hits the unique index.
 */
describe('[T6-M-A1][A-4] TicketIncidentSink over ops.raise_ticket', () => {
  let h: Harness;
  let sink: TicketIncidentSink;
  const documentId = randomUUID();
  const keys: string[] = [];

  beforeAll(async () => {
    h = await openHarness();
    sink = new TicketIncidentSink(h.runtime.db, createUuidV7Generator(systemClock));
  });
  afterAll(async () => {
    for (const k of keys) adminSql(`DELETE FROM ops.discrepancy_ticket WHERE dedupe_key = '${k}'`);
    await h?.close();
  });

  const exhausted = (id: string) =>
    ({
      priority: 'P1',
      category: 'DOCUMENT_REDRIVE_EXHAUSTED',
      dedupeKey: incidentKey('DOC_REDRIVE', id),
      summary: { documentId: id, runs: 6 },
    }) as const;

  it('five raises of one key leave ONE open ticket with the digest rolled; another key opens another', async () => {
    const first = exhausted(documentId);
    keys.push(first.dedupeKey);
    for (let tick = 0; tick < 5; tick += 1) await sink.raise(first);
    expect(count(first.dedupeKey)).toBe(1);
    expect(
      adminSql(
        `SELECT priority || '|' || category || '|' || tg_digest_roll_count || '|' || summary_struct::text FROM ops.discrepancy_ticket WHERE dedupe_key = '${first.dedupeKey}'`,
      ),
    ).toBe(`P1|DOCUMENT_REDRIVE_EXHAUSTED|5|{"runs": 6, "documentId": "${documentId}"}`);
    const other = exhausted(randomUUID());
    keys.push(other.dedupeKey);
    await sink.raise(other);
    expect(count(other.dedupeKey)).toBe(1);
  });

  it('a RESOLVED ticket does not absorb the next occurrence: it opens a new ticket', async () => {
    const inc = exhausted(randomUUID());
    keys.push(inc.dedupeKey);
    await sink.raise(inc);
    adminSql(
      `UPDATE ops.discrepancy_ticket SET status = 'RESOLVED', resolved_at = now() WHERE dedupe_key = '${inc.dedupeKey}'`,
    );
    await sink.raise(inc);
    expect(count(inc.dedupeKey, 'true')).toBe(2);
    expect(count(inc.dedupeKey)).toBe(1);
  });

  it('the requirement-code incident carries only the public code and the registry version', async () => {
    const code = toRequirementCode('A_TICKET_SINK_PROBE');
    const inc = {
      priority: 'P1',
      category: 'REQUIREMENT_CODE_UNCLASSIFIED',
      dedupeKey: incidentKey('REQ_UNCLASSIFIED', code),
      summary: { requirementCode: code, registryVersion: 3 },
    } as const;
    keys.push(inc.dedupeKey);
    await sink.raise(inc);
    expect(
      adminSql(
        `SELECT summary_struct::text FROM ops.discrepancy_ticket WHERE dedupe_key = '${inc.dedupeKey}'`,
      ),
    ).toBe('{"registryVersion": 3, "requirementCode": "A_TICKET_SINK_PROBE"}');
  });

  it('CONTROL: without the function a second row with the same open key is refused by the unique index (23505)', () => {
    const key = incidentKey('DOC_REDRIVE', randomUUID());
    keys.push(key);
    const insert = (): string =>
      `INSERT INTO ops.discrepancy_ticket (id, priority, category, dedupe_key, summary_struct) VALUES ('${randomUUID()}', 'P1', 'TEST_CONTROL', '${key}', '{}')`;
    adminSql(insert());
    expect(() => adminSql(insert())).toThrow(/uq_ops_ticket_open_dedupe/);
  });
});
