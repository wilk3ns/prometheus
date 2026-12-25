import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { adminSql } from '@prometheus/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { OrphanedOrder } from '../src/modules/commerce/settlement/ports.js';
import { KyselyReservationHealStore } from '../src/modules/commerce/infra/settlement/kysely-reservation-heal-store.js';
import { createUuidV7Generator, systemClock } from '@prometheus/kernel';
import { commerceIt, seedCatalog, type Catalog } from './support/commerce-it.js';
import { openHarness, type Harness } from './support/core-it.js';

/**
 * [ENG-T8 P17.0][reviewer FSTAB M1] the credit-reservation healer reads its whole scan. An order it cannot explain stays in the scan for good; with the old single page (`LIMIT 100`, no order) enough of
 * them hid a healable order from every run. Here 101 orders no run can heal stand in front of one that a run can.
 */
const UNHEALABLE = 101;

describe('[ENG-T8 P17.0][M1] the reservation healer reads its scan to the end', () => {
  let h: Harness;
  let cat: Catalog;
  let c: ReturnType<typeof commerceIt>;
  /** The tag of the planted rows: their `order_ref` starts with it. */
  const tag = `HS${randomUUID().slice(0, 6)}`;
  let healable = '';
  let owner = '';

  beforeAll(async () => {
    h = await openHarness({
      PRICING_CATALOG: 'OPTION_C_VAT_INCLUSIVE',
      AZ_VAT_REGIME: 'POST_STS_INCLUSIVE',
      VAT_REGISTRATIONS_JSON: JSON.stringify({ AZ: 'AZ1234567890' }),
      CAMPAIGNS_ENABLED: 'false',
    });
    cat = await seedCatalog(randomUUID().slice(0, 6));
    c = commerceIt(() => h);
    const s = await c.buyer('heal-scan');
    owner = s.applicantId;
    await c.earn(owner, 'SWAP_CREDIT', 2300);
    healable = (await c.placeOrder(s, [cat.t2, cat.t3])).orderId;
    // the crash the healer exists for: the order is closed, its credit is still RESERVED
    adminSql(`SET session_replication_role = replica;
      UPDATE commerce."order" SET status = 'CANCELLED' WHERE id = '${healable}';`);
    // 101 older orders that FAILED without a refund: copies of the same order, each with a RESERVED credit of its own. Their ids sort first, too
    adminSql(`SET session_replication_role = replica;
      INSERT INTO commerce."order"
        SELECT (jsonb_populate_record(o, jsonb_build_object('id', ('00000000-0000-4000-8000-' || lpad(n::text, 12, '0')), 'order_ref', '${tag}-' || n, 'status', 'FAILED',
                 'provider_payment_intent_id', NULL, 'created_at', '2020-01-01T00:00:00Z'))).*
          FROM commerce."order" o, generate_series(1, ${UNHEALABLE}) n WHERE o.id = '${healable}';
      INSERT INTO commerce.credit_ledger (id, applicant_id, credit_type, status, amount_eur_cents, root_id, season_code, reason_code, order_id, expires_at)
        SELECT o.id, o.applicant_id, 'SWAP_CREDIT', 'RESERVED', 100, o.id, o.season_code, 'RESERVED_FOR_ORDER', o.id, now() + interval '30 days'
          FROM commerce."order" o WHERE o.order_ref LIKE '${tag}-%';`);
  });
  afterAll(async () => {
    adminSql(`SET session_replication_role = replica;
      DELETE FROM commerce.credit_ledger WHERE order_id IN (SELECT id FROM commerce."order" WHERE order_ref LIKE '${tag}-%');
      DELETE FROM commerce."order" WHERE order_ref LIKE '${tag}-%';`);
    await h?.close();
  });

  const reserved = () =>
    adminSql(
      `SELECT count(*) FROM commerce.credit_head WHERE order_id = '${healable}' AND status = 'RESERVED'`,
    );

  it('CONTROL: the old scan (LIMIT 100, no order) returns only orders that cannot be healed, on every run', async () => {
    const old = () =>
      sql<{ order_id: string }>`
      SELECT DISTINCT h.order_id FROM commerce.credit_head h JOIN commerce."order" o ON o.id = h.order_id
       WHERE h.status = 'RESERVED' AND o.status IN ('CANCELLED', 'FAILED') LIMIT 100`.execute(h.runtime.db);
    for (let run = 0; run < 3; run += 1) {
      const { rows } = await old();
      expect(rows).toHaveLength(100);
      expect(rows.map((r) => r.order_id)).not.toContain(healable);
    }
  });

  it('the pages follow each other without a gap or a repeat, the oldest first, and end with an empty one', async () => {
    const store = new KyselyReservationHealStore(
      h.runtime.db,
      { driver: () => Promise.reject(new Error('the scan heals nothing')) },
      createUuidV7Generator(systemClock),
    );
    const seen: OrphanedOrder[] = [];
    let page = await store.orphanedOrders();
    expect(page).toHaveLength(100);
    while (page.length > 0) {
      seen.push(...page);
      page = await store.orphanedOrders(page.at(-1));
    }
    const orders = seen.map((o) => o.orderId);
    expect(new Set(orders).size).toBe(orders.length);
    expect(orders.filter((id) => id.startsWith('00000000-0000-4000-8000-'))).toHaveLength(UNHEALABLE);
    // every planted order is older, so the healable one stands behind all of them
    expect(orders.indexOf(healable)).toBeGreaterThanOrEqual(UNHEALABLE);
  });

  it('one run of the settlement audit heals the order behind them', async () => {
    expect(reserved()).toBe('1');
    await h.runtime.commerce.audit.run(new Date());
    expect(reserved()).toBe('0');
    expect((await c.heads(owner)).filter((x) => x.status === 'AVAILABLE')).toHaveLength(1);
  }, 120_000);
});
