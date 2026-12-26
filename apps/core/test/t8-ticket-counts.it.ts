import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminSql } from '@prometheus/db/testing';
import { KyselyTicketAlertStore } from '../src/modules/ops/index.js';
import { openHarness, type Harness } from './support/core-it.js';

/** [ENG-T8 P8b] the counts `selfhost:status` prints, over the real table as `app_core`: unresolved P0 / P1 and the pages still owed. */
describe('[ENG-T8 P8b] ticket counts', () => {
  let h: Harness;
  const ids: string[] = [];
  beforeAll(async () => {
    h = await openHarness();
  });
  afterAll(async () => {
    if (ids.length > 0)
      adminSql(`DELETE FROM ops.discrepancy_ticket WHERE id IN (${ids.map((i) => `'${i}'`).join(',')})`);
    await h?.close();
  });

  const ticket = (priority: string, status: string, sent: boolean): void => {
    const id = randomUUID();
    ids.push(id);
    const resolved = status === 'RESOLVED' || status === 'DISMISSED' ? 'now()' : 'NULL';
    adminSql(
      `INSERT INTO ops.discrepancy_ticket (id, priority, category, status, dedupe_key, summary_struct, tg_alert_sent_at, resolved_at)
       VALUES ('${id}', '${priority}', 'IT_COUNTS', '${status}', 'it-counts:${id}', '{}', ${sent ? 'now()' : 'NULL'}, ${resolved})`,
    );
  };

  it('counts open and claimed P0 / P1, and as unsent only an OPEN one without a page; P2 and closed tickets count nowhere', async () => {
    const store = new KyselyTicketAlertStore(h.runtime.db);
    const before = await store.counts();
    ticket('P0', 'OPEN', false);
    ticket('P0', 'IN_PROGRESS', false);
    ticket('P1', 'OPEN', true);
    ticket('P1', 'OPEN', false);
    ticket('P1', 'RESOLVED', false);
    ticket('P0', 'DISMISSED', false);
    ticket('P2', 'OPEN', false);
    const after = await store.counts();
    expect({
      openP0: after.openP0 - before.openP0,
      openP1: after.openP1 - before.openP1,
      unsentPages: after.unsentPages - before.unsentPages,
    }).toEqual({ openP0: 2, openP1: 2, unsentPages: 2 });
  });
});
