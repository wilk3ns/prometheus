import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminSql } from '@prometheus/db/testing';
import { createUuidV7Generator, fixedClock, systemClock } from '@prometheus/kernel';
import { receiptAlarmIncident } from '../src/composition/msg.js';
import { KyselyOutboxStore, ReceiptGroupWatch } from '../src/modules/msg/index.js';
import { TicketIncidentSink } from '../src/modules/ops/index.js';
import { openHarness, type Harness } from './support/core-it.js';

/**
 * [T6-M-A1 cycle 2][architect F-1][VOS55][T4 M-l] the receipt-age alarm that settle-on-enqueue took away: a RECEIPT group still PENDING
 * 60 s after its first row was enqueued with nothing handed to the provider is a P1 `RECEIPT_NOT_SENT`; 15 minutes without a delivery is a
 * P0 `RECEIPT_UNDELIVERED`; a repeat sweep rolls the open ticket's counter instead of paging again. Real SQL, real ticket sink; the clock
 * is injected, so the ages are exact.
 */
describe('[T6-M-A1 cycle 2][F-1] ReceiptGroupWatch', () => {
  let h: Harness;
  let store: KyselyOutboxStore;
  let sink: TicketIncidentSink;
  const mine = new Set<string>();
  const enqueuedAt = new Date('2026-12-01T10:00:00.000Z');

  beforeAll(async () => {
    h = await openHarness();
    const ids = createUuidV7Generator(systemClock);
    store = new KyselyOutboxStore(h.runtime.db, ids);
    sink = new TicketIncidentSink(h.runtime.db, ids);
  });
  afterAll(async () => {
    for (const key of mine) {
      adminSql(`DELETE FROM ops.discrepancy_ticket WHERE dedupe_key LIKE 'RECEIPT_AGE:${key}:%'`);
      adminSql(`DELETE FROM msg.outbox WHERE delivery_group_key = '${key}'`);
      adminSql(`DELETE FROM msg.delivery_group WHERE group_key = '${key}'`);
    }
    await h?.close();
  });

  /** A RECEIPT group with one row of the given status, created at `enqueuedAt` (the table default `now()` is overridden). */
  const group = (
    row: 'QUEUED' | 'SENT',
    groupStatus: 'PENDING' | 'DELIVERED' | 'DELIVERY_BOUNCED_PORTAL_FALLBACK' = 'PENDING',
  ): { key: string; orderId: string } => {
    const orderId = randomUUID();
    const key = `receipt:${orderId}`;
    mine.add(key);
    const shape =
      groupStatus === 'PENDING'
        ? ''
        : groupStatus === 'DELIVERED'
          ? ", first_delivered_at = '2026-12-01T10:00:30Z'"
          : ", all_bounced_at = '2026-12-01T10:00:30Z'";
    adminSql(
      `INSERT INTO msg.delivery_group (group_key, kind, order_id, created_at) VALUES ('${key}', 'RECEIPT', '${orderId}', '${enqueuedAt.toISOString()}')`,
    );
    if (shape !== '')
      adminSql(`UPDATE msg.delivery_group SET status = '${groupStatus}'${shape} WHERE group_key = '${key}'`);
    const id = randomUUID();
    adminSql(
      `INSERT INTO msg.outbox (id, idempotency_key, delivery_group_key, order_id, recipient_role, channel, purpose, recipient_hmac, template_key,
                               locale, payload_json, status, provider_message_id, attempts, next_attempt_at, created_at)
       VALUES ('${id}', 'watch:${id}', '${key}', '${orderId}', 'APPLICANT', 'EMAIL', 'TRANSACTIONAL', '${'c'.repeat(64)}', 'receipt.vos55', 'en', '{}',
               '${row}', ${row === 'SENT' ? `'re_${id.slice(0, 12)}'` : 'NULL'}, ${row === 'SENT' ? 1 : 0}, ${row === 'SENT' ? 'NULL' : "'2026-12-01T10:00:00Z'"},
               '${enqueuedAt.toISOString()}')`,
    );
    return { key, orderId };
  };

  /** Runs the watch as of `ageS` seconds after the enqueue, over the given groups only (the table is shared with other files and tests). */
  const sweep = (ageS: number, ...groups: ReadonlyArray<{ key: string }>) =>
    new ReceiptGroupWatch({
      store: {
        staleReceiptGroups: async (now, minAgeS) =>
          (await store.staleReceiptGroups(now, minAgeS)).filter((g) =>
            groups.some((x) => x.key === g.groupKey),
          ),
      },
      clock: fixedClock(new Date(enqueuedAt.getTime() + ageS * 1000)),
      onAlarm: (alarm) => sink.raise(receiptAlarmIncident(alarm)),
    }).run();
  const tickets = (key: string, level: 'P1' | 'P0'): number =>
    Number(
      adminSql(
        `SELECT count(*) FROM ops.discrepancy_ticket WHERE dedupe_key = 'RECEIPT_AGE:${key}:${level}' AND status IN ('OPEN','IN_PROGRESS')`,
      ),
    );

  it('+61 s with the row still QUEUED: exactly one P1 RECEIPT_NOT_SENT carrying group, order and age only', async () => {
    const g = group('QUEUED');
    expect(await sweep(61, g)).toEqual({ p1: 1, p0: 0 });
    expect(tickets(g.key, 'P1')).toBe(1);
    expect(tickets(g.key, 'P0')).toBe(0);
    expect(
      adminSql(
        `SELECT priority || '|' || category || '|' || summary_struct::text FROM ops.discrepancy_ticket WHERE dedupe_key = 'RECEIPT_AGE:${g.key}:P1'`,
      ),
    ).toBe(`P1|RECEIPT_NOT_SENT|{"ageS": 61, "orderId": "${g.orderId}", "groupKey": "${g.key}"}`);
  });

  it('CONTROL: the same age with the row SENT (handed over) raises nothing; a QUEUED row at +59 s raises nothing', async () => {
    const sent = group('SENT');
    const young = group('QUEUED');
    expect(await sweep(61, sent)).toEqual({ p1: 0, p0: 0 });
    expect(tickets(sent.key, 'P1')).toBe(0);
    expect(tickets(sent.key, 'P0')).toBe(0);
    expect(await sweep(59, young)).toEqual({ p1: 0, p0: 0 });
    expect(tickets(young.key, 'P1')).toBe(0);
  });

  it('+15 min with the row SENT (never delivered): exactly one P0 RECEIPT_UNDELIVERED', async () => {
    const g = group('SENT');
    expect(await sweep(15 * 60, g)).toEqual({ p1: 0, p0: 1 });
    expect(tickets(g.key, 'P0')).toBe(1);
    expect(tickets(g.key, 'P1')).toBe(0);
    expect(
      adminSql(
        `SELECT priority || '|' || category FROM ops.discrepancy_ticket WHERE dedupe_key = 'RECEIPT_AGE:${g.key}:P0'`,
      ),
    ).toBe('P0|RECEIPT_UNDELIVERED');
  });

  it('a sweep run twice (and a third time later) leaves ONE open ticket whose counter rolled; another group opens its own ticket', async () => {
    const g = group('QUEUED');
    const other = group('QUEUED');
    await sweep(61, g, other);
    await sweep(61, g, other);
    expect(tickets(g.key, 'P1')).toBe(1);
    expect(tickets(other.key, 'P1')).toBe(1);
    expect(
      adminSql(
        `SELECT tg_digest_roll_count FROM ops.discrepancy_ticket WHERE dedupe_key = 'RECEIPT_AGE:${g.key}:P1'`,
      ),
    ).toBe('2');
    await sweep(120, g);
    expect(tickets(g.key, 'P1')).toBe(1);
    expect(
      adminSql(
        `SELECT tg_digest_roll_count FROM ops.discrepancy_ticket WHERE dedupe_key = 'RECEIPT_AGE:${g.key}:P1'`,
      ),
    ).toBe('3');
  });

  it('CONTROL: a DELIVERED group and a portal-fallback group are not stuck receipts (the fallback has its own P1)', async () => {
    const delivered = group('SENT', 'DELIVERED');
    const fallback = group('QUEUED', 'DELIVERY_BOUNCED_PORTAL_FALLBACK');
    await sweep(20 * 60, delivered, fallback);
    for (const g of [delivered, fallback]) {
      expect(tickets(g.key, 'P1')).toBe(0);
      expect(tickets(g.key, 'P0')).toBe(0);
    }
  });
});
