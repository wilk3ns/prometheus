import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { runTx } from '@prometheus/db';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { FieldDigester } from '../src/modules/compliance/index.js';
import { TicketIncidentSink } from '../src/modules/ops/index.js';
import { KIND_PRIORITY } from '../src/modules/commerce/domain/obligations.js';
import { releaseForOrderIn } from '../src/modules/commerce/infra/credit-ledger.js';
import { lockApplicantAndOrder } from '../src/modules/commerce/infra/locks.js';
import { ObligationQueue, ObligationWriter, SettlementStore } from '../src/modules/commerce/index.js';
import { openHarness, type Harness } from './support/core-it.js';
import { commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';

/**
 * [T4-G5][consult item 8] CLOSE-vs-PAID. A payment window expiry must never undo a payment: every succeeded PI ends
 * PAID (or carries a FULL_REFUND), and no order is both CANCELLED-with-credits-released and paid. The owner is the CAS
 * inside T-CLOSE (status still open AND `pi IS NOT DISTINCT FROM` the one the handler decided on); the control runs the
 * same close WITHOUT that CAS on an already PAID order and breaks it.
 */
describe('[T4-G5] CLOSE-vs-PAID', () => {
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
  const db = () => h.runtime.db;

  it('window-expiry CLOSE injected on mid-payment orders (8 rounds x 6): every succeeded PI ends PAID or refunded, never CANCELLED-and-released', async () => {
    for (let round = 0; round < 8; round += 1) {
      const runs = await Promise.all(
        Array.from({ length: 6 }, async (_, i) => {
          const s = await c.buyer(`cvp-${round}-${i}`);
          await c.earn(s.applicantId, 'SWAP_CREDIT', 700);
          return { s, ...(await c.placeOrder(s, [cat.t2, cat.t3])) };
        }),
      );
      for (const r of runs) c.fake().confirm(r.intentId, { outcome: 'succeeded' });
      await Promise.all(
        runs.flatMap((r) => [
          (async () => {
            const id = await h.runtime.commerce.orders.requestClose(r.orderId, 'WINDOW_EXPIRED');
            if (id !== undefined) await h.runtime.commerce.driver.kick(id);
          })(),
          c.webhook(c.fake().signedEvent('payment_intent.succeeded', r.intentId)),
        ]),
      );
      await c.settle();
      for (const r of runs) {
        const row = await c.orderRow(r.orderId);
        const refunds = (await c.obligations(r.orderId)).filter((o) => o.kind === 'FULL_REFUND');
        expect(row.status === 'PAID' || refunds.length > 0, `${r.orderId}: ${row.status}`).toBe(true);
        const heads = (await c.heads(r.s.applicantId)).map((x) => x.status);
        // CANCELLED-and-released with a succeeded payment and no refund is the forbidden state
        expect(row.status === 'CANCELLED' && heads.includes('AVAILABLE') && refunds.length === 0).toBe(false);
      }
    }
  }, 600_000);

  it('CAS owns it: the real T-CLOSE no-ops on a PAID order; the same close without the CAS cancels it (control breaks)', async () => {
    const digester = new FieldDigester(
      readFileSync(join(process.env['SECRETS_DIR'] ?? '', 'compliance_digest_key'), 'utf8').trimEnd(),
    );
    const ids = createUuidV7Generator(systemClock);
    const log = (): void => undefined;
    const writer = new ObligationWriter(ids, log);
    const queue = new ObligationQueue(db(), log, writer);
    const store = new SettlementStore({
      db: db(),
      ids,
      clock: systemClock,
      writer,
      digester,
      incidents: new TicketIncidentSink(db(), ids),
      log,
    });

    const claimClose = async (orderId: string) => {
      const enq = await runTx(db(), 'COMMERCE', (trx) =>
        writer.enqueueIn(trx, {
          kind: 'CLOSE_ORDER',
          dedupeKey: `close:${orderId}`,
          orderId,
          reasonCode: 'WINDOW_EXPIRED',
        }),
      );
      const claimed = await queue.claim({ priorityOnly: false, onlyId: enq.id });
      expect(claimed).toBeDefined();
      return claimed as NonNullable<typeof claimed>;
    };
    const paidOrder = async (tag: string) => {
      const s = await c.buyer(tag);
      await c.earn(s.applicantId, 'SWAP_CREDIT', 700);
      const placed = await c.placeOrder(s, [cat.t2, cat.t3]);
      expect(await c.payStatus(placed.intentId)).toBe('PAID');
      return { s, ...placed };
    };

    // real closeIn: the CAS refuses (NOT_OPEN), the order stays PAID, credits stay CONSUMED
    const a = await paidOrder('cvp-cas-real');
    const claimedA = await claimClose(a.orderId);
    const real = await runTx(db(), 'COMMERCE', (trx) =>
      store.closeIn(trx, claimedA, a.intentId, 'WINDOW_EXPIRED'),
    );
    expect(real).toBe('DONE');
    expect((await c.orderRow(a.orderId)).status).toBe('PAID');
    expect((await c.heads(a.s.applicantId)).map((x) => x.status)).toEqual(['CONSUMED']);

    // control: same locks, status/PI compare removed. The credit function is a second owner (it refuses to release
    // CONSUMED credits: UNPAID_RELEASE_ONLY), so the control only moves the order row, and that alone is the break.
    const b = await paidOrder('cvp-cas-mutant');
    await expect(runTx(db(), 'COMMERCE', (trx) => releaseForOrderIn(trx, b.orderId))).rejects.toMatchObject({
      message: expect.stringContaining('UNPAID_RELEASE_ONLY') as unknown,
    });
    await runTx(db(), 'COMMERCE', async (trx) => {
      await lockApplicantAndOrder(trx, b.orderId);
      await sql`UPDATE commerce."order" SET status = 'CANCELLED', close_reason = 'WINDOW_EXPIRED' WHERE id = ${b.orderId}::uuid`.execute(
        trx,
      );
    });
    expect((await c.orderRow(b.orderId)).status).toBe('CANCELLED');
    expect(c.fake().refunds.length).toBe(0);
    void KIND_PRIORITY;
  }, 240_000);
});
