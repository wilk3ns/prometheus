import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { systemClock, createUuidV7Generator } from '@prometheus/kernel';
import { ObligationWriter, SettlementAudit } from '../src/modules/commerce/index.js';
import { KyselyAuditStore } from '../src/modules/commerce/infra/settlement/kysely-audit-store.js';
import { KyselyDeletionAuditStore } from '../src/modules/commerce/infra/settlement/kysely-deletion-audit-store.js';
import { openHarness, type Harness } from './support/core-it.js';
import { adminCleanupTx, adminSql, commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { captureEvents } from './support/voice-it.js';

/**
 * [T4-G6][annex-H M-3][consult-2 Q4] the refund / receipt alerting contract: P0 on a permanent failure within one
 * pass, P0 UNKNOWN_OUTCOME past the 22h55 cutoff, age alerts that survive re-arms, VOS55 thresholds, daily backlog.
 */
describe('[T4-G6] settlement alerts (M-3)', () => {
  let h: Harness;
  let cat: Catalog;
  beforeAll(async () => {
    h = await openHarness({ PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE', FOUNDING_BETA_ENABLED: 'false' });
    cat = await seedCatalog(randomUUID().slice(0, 6));
  });
  afterAll(async () => {
    await h?.close();
  });
  const c = commerceIt(() => h);

  /** An order whose refund create fails transiently, leaving a PENDING FULL_REFUND with consecutive_failures 1. */
  const failingRefund = async (tag: string) => {
    // earlier tests leave open obligations behind: park their timers so only THIS order's refund consumes the script
    adminSql(
      `UPDATE apps.due_timer SET run_at = now() + interval '1 day' WHERE kind = 'COMMERCE_DRIVE' AND fired_at IS NULL`,
    );
    const s = await c.buyer(tag);
    const { orderId, intentId } = await c.placeOrder(s, [cat.t2, cat.t3]);
    c.fake().tamper(intentId, { amountCents: 100n, pricedSha256: '0'.repeat(64) });
    c.fake().failNextRefunds(['error']);
    await c.pay(intentId);
    await c.approveRefunds();
    const ob = (await c.obligations(orderId)).find((o) => o.kind === 'FULL_REFUND');
    expect(ob?.status).toBe('PENDING');
    return ob?.id ?? '';
  };

  it('a transient failure past the 22h55 cutoff goes to MANUAL / UNKNOWN_OUTCOME with a P0 (no payer mail)', async () => {
    const id = await failingRefund('m3-cutoff');
    adminSql(
      `UPDATE commerce.settlement_obligation SET first_create_sent_at = now() - interval '23 hours' WHERE id = '${id}'`,
    );
    const events = captureEvents();
    try {
      await c.makeDue(id);
      await c.settle();
    } finally {
      events.restore();
    }
    const row = await h.runtime.db
      .selectFrom('commerce.settlement_obligation')
      .select(['status', 'reason_code'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ status: 'MANUAL_PAYOUT_REQUIRED', reason_code: 'UNKNOWN_OUTCOME' });
    expect(events.named('MANUAL_PAYOUT_REQUIRED')).toContainEqual(
      expect.objectContaining({ severity: 'P0' }),
    );
  });

  it('a refund failing for over an hour raises P0 OBLIGATION_AGED even though every re-arm refreshed updated_at; once per crossing', async () => {
    const id = await failingRefund('m3-aged');
    adminSql(
      `UPDATE commerce.settlement_obligation SET created_at = now() - interval '2 hours', updated_at = now() WHERE id = '${id}'`,
    );
    const events = captureEvents();
    try {
      await h.runtime.commerce.audit.run(new Date());
      await h.runtime.commerce.audit.run(new Date());
    } finally {
      events.restore();
    }
    const mine = events.named('OBLIGATION_AGED').filter((e) => e['obligationId'] === id);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ severity: 'P0' });
  });

  it('a dead driver is caught: an open obligation whose timer is overdue alerts although it never failed', async () => {
    const id = await failingRefund('m3-dead');
    adminSql(
      `UPDATE commerce.settlement_obligation SET consecutive_failures = 0, created_at = now() - interval '20 minutes' WHERE id = '${id}'`,
    );
    adminSql(
      `UPDATE apps.due_timer SET run_at = now() - interval '10 minutes' WHERE dedupe_key = 'drive:${id}'`,
    );
    const events = captureEvents();
    try {
      await h.runtime.commerce.audit.run(new Date());
    } finally {
      events.restore();
    }
    expect(events.named('OBLIGATION_AGED').filter((e) => e['obligationId'] === id)).toEqual([
      expect.objectContaining({ severity: 'P1' }),
    ]);
  });

  it('VOS55 receipt during a mailer outage: P1 after 60 s, P0 after 15 min', async () => {
    const refundId = await failingRefund('m3-receipt');
    // a refund row can no longer be re-labelled (the gate freezes its kind): the receipt under test is its own failing row
    const id = randomUUID();
    adminSql(
      `INSERT INTO commerce.settlement_obligation (id, dedupe_key, kind, order_id, reason_code, status, consecutive_failures, created_at)
       SELECT '${id}', 'mail:vos55:alerts:${id}', 'SEND_RECEIPT', order_id, 'RECEIPT', 'PENDING', 1, now() - interval '61 seconds'
         FROM commerce.settlement_obligation WHERE id = '${refundId}';
       INSERT INTO apps.due_timer (id, kind, dedupe_key, target_id, payload_json, run_at)
       VALUES (gen_random_uuid(), 'COMMERCE_DRIVE', 'drive:${id}', '${id}', '{}', now() + interval '1 day')`,
    );
    const events = captureEvents();
    try {
      await h.runtime.commerce.audit.run(new Date());
      adminSql(
        `UPDATE commerce.settlement_obligation SET created_at = now() - interval '16 minutes' WHERE id = '${id}'`,
      );
      await h.runtime.commerce.audit.run(new Date());
    } finally {
      events.restore();
    }
    expect(
      events
        .named('OBLIGATION_AGED')
        .filter((e) => e['obligationId'] === id)
        .map((e) => e['severity']),
    ).toEqual(['P1', 'P0']);
  });

  it('the MANUAL_PAYOUT backlog alert fires once per UTC day', async () => {
    await failingRefund('m3-backlog');
    adminSql(
      `UPDATE commerce.settlement_obligation SET status = 'MANUAL_PAYOUT_REQUIRED' WHERE kind = 'FULL_REFUND' AND status = 'PENDING'`,
    );
    const events = captureEvents();
    try {
      await h.runtime.commerce.audit.run(new Date('2031-03-01T08:00:00Z'));
      await h.runtime.commerce.audit.run(new Date('2031-03-01T20:00:00Z'));
      await h.runtime.commerce.audit.run(new Date('2031-03-02T08:00:00Z'));
    } finally {
      events.restore();
    }
    expect(events.named('MANUAL_PAYOUT_BACKLOG')).toHaveLength(2);
  });

  /** A MANUAL_PAYOUT_REQUIRED refund that an operator claimed `hoursAgo` hours ago (claim audit row back-dated by the superuser). */
  const claimedManual = async (tag: string, hoursAgo: number): Promise<string> => {
    const id = await failingRefund(tag);
    // the claim audit row is back-dated, so the guard trigger (audit row of the same instant) is bypassed inside ONE
    // transaction with SET LOCAL (test database only: adminCleanupTx is fail-closed on the *_it name)
    adminCleanupTx([
      `INSERT INTO commerce.settlement_resolution_audit (obligation_id, action, operator_id, note_code, created_at)
       VALUES ('${id}', 'CLAIM', 'finance.anna', 'CLAIM_FOR_WIRE_EXECUTION', now() - interval '${hoursAgo} hours')`,
      `UPDATE commerce.settlement_obligation SET status = 'MANUAL_PAYOUT_REQUIRED', ops_resolution = 'CLAIM_IN_PROGRESS' WHERE id = '${id}'`,
    ]);
    return id;
  };
  const staleFor = (events: ReturnType<typeof captureEvents>, id: string) =>
    events.named('CLAIM_STALE').filter((e) => e['obligationId'] === id);

  it('[R-2] a claim nobody settled or aborted within the TTL raises a P0 CLAIM_STALE, once per UTC day per replica', async () => {
    const stale = await claimedManual('claim-stale', 30);
    const fresh = await claimedManual('claim-fresh', 1);
    const events = captureEvents();
    try {
      const now = new Date();
      await h.runtime.commerce.audit.run(now);
      await h.runtime.commerce.audit.run(new Date(now.getTime() + 60_000));
      expect(staleFor(events, stale)).toEqual([
        expect.objectContaining({ severity: 'P0', ttlHours: 24, obligationId: stale }),
      ]);
      expect(staleFor(events, fresh)).toHaveLength(0); // inside the TTL: control
      // the next UTC day it repeats (the money is still owed) ...
      await h.runtime.commerce.audit.run(new Date(now.getTime() + 25 * 3_600_000));
      expect(staleFor(events, stale)).toHaveLength(2);
      // ... and a second replica (fresh in-memory dedupe) repeats it once: documented, deliberate
      const replicaWriter = new ObligationWriter(createUuidV7Generator(systemClock), () => undefined);
      const replica = new SettlementAudit({
        store: new KyselyAuditStore(h.runtime.db, replicaWriter),
        deletionStore: new KyselyDeletionAuditStore(h.runtime.db),
        writer: replicaWriter,
        log: (e) => console.warn(JSON.stringify(e)),
        kick: () => Promise.resolve(),
        claimStaleAfterMs: 24 * 3_600_000,
        intentConfirmation: { run: () => Promise.resolve({ adopted: 0, closed: 0, retrying: 0 }) },
        orphanIntents: { run: () => Promise.resolve({ ordersSwept: 0, cancelsEnqueued: 0 }) },
        healer: { run: () => Promise.resolve({ healed: 0, unexplained: 0 }) },
        refundWatch: { run: () => Promise.resolve({ raised: 0, closed: 0 }) },
      });
      await replica.run(new Date(now.getTime() + 25 * 3_600_000));
      expect(staleFor(events, stale)).toHaveLength(3);
    } finally {
      events.restore();
    }
  });

  it('[R-2] a settled or aborted claim stops alerting (the claimed row leaves the stale set)', async () => {
    const id = await claimedManual('claim-aborted', 40);
    adminSql(
      `INSERT INTO commerce.settlement_resolution_audit (obligation_id, action, operator_id, note_code)
       VALUES ('${id}', 'ABORT_CLAIM', 'finance.anna', 'CLAIM_RELEASED_BY_OPERATOR');
       UPDATE commerce.settlement_obligation SET ops_resolution = NULL WHERE id = '${id}'`,
    );
    const events = captureEvents();
    try {
      await h.runtime.commerce.audit.run(new Date());
      expect(staleFor(events, id)).toHaveLength(0);
    } finally {
      events.restore();
    }
  });
});
