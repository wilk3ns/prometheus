import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminSql } from '@prometheus/db/testing';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { RefusalCounters } from '../src/modules/admin/index.js';
import { TicketIncidentSink } from '../src/modules/ops/index.js';
import { fileClock, retireStateSince } from './support/it-isolation.js';
import { openOpsApiIt, type OpsApiIt } from './support/ops-api-it.js';

/**
 * [T6-M-C3][P2 item 3][A-9 / L-5] more than 20 refusals of one kind inside ten minutes open exactly ONE P2 `ADMIN_REFUSAL_SPIKE` ticket through the real ticket sink, with no reason, address or
 * admin in it; a second burst does not open a second ticket while the first is open.
 */
describe('[T6-M-C3][A-9] refusal spikes become one P2 ticket', () => {
  let it$: OpsApiIt;
  let clock: string;
  beforeAll(async () => {
    clock = fileClock();
    it$ = await openOpsApiIt();
  });
  afterAll(async () => {
    retireStateSince(clock);
    await it$?.close();
  });

  it('21 refused logins: 21 forwarded events, one ticket whose summary is a kind, a count and a window', async () => {
    const forwarded: unknown[] = [];
    const counters = new RefusalCounters(
      { record: (e) => void forwarded.push(e) },
      new TicketIncidentSink(it$.db, createUuidV7Generator(systemClock)),
      () => Date.now(),
      () => undefined,
    );
    adminSql(
      `UPDATE ops.discrepancy_ticket SET status = 'RESOLVED', resolved_at = now() WHERE dedupe_key = 'admin-refusal-spike:LOGIN_REFUSED' AND status = 'OPEN'`,
    );
    for (let i = 0; i < 21; i += 1) counters.record({ kind: 'LOGIN_REFUSED', reason: 'ASSERTION_INVALID' });
    for (
      let i = 0;
      i < 80 &&
      Number(
        adminSql(
          `SELECT count(*) FROM ops.discrepancy_ticket WHERE dedupe_key = 'admin-refusal-spike:LOGIN_REFUSED' AND status = 'OPEN'`,
        ),
      ) === 0;
      i += 1
    )
      await new Promise((r) => setTimeout(r, 25));
    expect(forwarded).toHaveLength(21);
    const row = adminSql(
      `SELECT priority || '|' || category || '|' || summary_struct::text FROM ops.discrepancy_ticket WHERE dedupe_key = 'admin-refusal-spike:LOGIN_REFUSED' AND status = 'OPEN'`,
    );
    const [priority, category, summary] = row.split('|');
    expect([priority, category]).toEqual(['P2', 'ADMIN_REFUSAL_SPIKE']);
    expect(JSON.parse(summary ?? '{}')).toEqual({ eventKind: 'LOGIN_REFUSED', count: 21, windowMinutes: 10 });
    expect(
      Number(
        adminSql(
          `SELECT count(*) FROM ops.discrepancy_ticket WHERE dedupe_key = 'admin-refusal-spike:LOGIN_REFUSED' AND status = 'OPEN'`,
        ),
      ),
    ).toBe(1);
  });
});
