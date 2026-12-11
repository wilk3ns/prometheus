import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { adminSql } from '@prometheus/db/testing';
import { CuratorRejectionWatch, KyselyRejectedRequestSource } from '../src/modules/admin/index.js';
import { TicketIncidentSink } from '../src/modules/ops/index.js';
import { openOpsApiIt, type OpsApiIt } from './support/ops-api-it.js';

/**
 * [T6-M-C2b][architect C1 section 5.2, MC2B-PART2 R1][guardrails: ADR-020 step-up] a curator outcome that says the proof does not hold becomes exactly one P1 ticket,
 * raised where the ticket grants are (the ops-api); a request that merely expired, an applied one and a stale one raise none.
 */
describe('[T6-M-C2b][R1] the curator rejection watch', () => {
  let it$: OpsApiIt;
  const ids: string[] = [];
  const outcome = (kind: string, detail: string | null): string => {
    const id = randomUUID();
    ids.push(id);
    adminSql(
      `INSERT INTO wiki.curator_request_outcome (request_id, outcome, detail_code) VALUES ('${id}', '${kind}', ${detail === null ? 'NULL' : `'${detail}'`})`,
    );
    return id;
  };
  const tickets = (id: string): number =>
    Number(
      adminSql(
        `SELECT count(*) FROM ops.discrepancy_ticket WHERE dedupe_key = 'wiki-step-up-rejected:${id}'`,
      ),
    );

  beforeAll(async () => {
    it$ = await openOpsApiIt();
  });
  afterAll(async () => {
    for (const id of ids)
      adminSql(`DELETE FROM ops.discrepancy_ticket WHERE dedupe_key = 'wiki-step-up-rejected:${id}'`);
    await it$?.close();
  });

  it('raises one P1 per tampered-proof rejection, never again (even after the ticket is resolved), and none for expiry, applied or stale outcomes', async () => {
    const watch = new CuratorRejectionWatch(
      new KyselyRejectedRequestSource(it$.db),
      new TicketIncidentSink(it$.db, createUuidV7Generator(systemClock)),
      () => undefined,
    );
    await watch.tick(); // drain what earlier files left
    const tampered = outcome('REJECTED_STEP_UP', 'PAYLOAD_HASH_MISMATCH');
    const rehomed = outcome('REJECTED_STEP_UP', 'REQUEST_ID_MISMATCH');
    const expired = outcome('REJECTED_STEP_UP', 'INBOX_EXPIRED');
    const applied = outcome('APPLIED', null);
    const stale = outcome('REJECTED_STALE_VERSION', null);
    expect(await watch.tick()).toBe(2);
    expect([tampered, rehomed].map(tickets)).toEqual([1, 1]);
    expect([expired, applied, stale].map(tickets)).toEqual([0, 0, 0]);
    expect(
      adminSql(
        `SELECT priority || ' ' || category FROM ops.discrepancy_ticket WHERE dedupe_key = 'wiki-step-up-rejected:${tampered}'`,
      ),
    ).toBe('P1 WIKI_STEP_UP_REJECTED');
    adminSql(
      `UPDATE ops.discrepancy_ticket SET status = 'RESOLVED', resolved_at = now() WHERE dedupe_key = 'wiki-step-up-rejected:${tampered}'`,
    );
    expect(await watch.tick()).toBe(0);
    expect(tickets(tampered)).toBe(1);
  });
});
